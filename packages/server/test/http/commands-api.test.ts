/**
 * `POST /api/surface/commands` on the assembled bridge: a real {@link AgentVoxServer} listening on
 * loopback, with only OpenAI's network replaced. Each command goes through the real route, the
 * dispatcher and the bridge's handlers, and the test checks the answer, the published bridge
 * state and what reached the voice model's sideband.
 *
 * Expected values follow the architecture design's "Commands" and "Decided" sections (the mic
 * holder's mute is never refused or reverted) and the plan's Task 10 handler table, written by
 * hand.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Commands", "Decided")
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 10)
 * @see https://developers.openai.com/api/docs/guides/voice-webrtc?api=live (SDP exchange shape)
 * @see https://developers.openai.com/api/docs/models/gpt-live-1.1 (GPT-Live model identifier)
 * @see https://platform.openai.com/docs/guides/error-codes (401 for a refused key, 403 for access)
 */
import { request, ServerResponse } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BridgeState, SurfaceIdentity } from "@agtvox/contracts";
import { SessionResolutionError } from "../../src/claude/sessions.js";
import { execRunCommand, type RunCommand } from "../../src/claude/run-command.js";
import type { BoundSession } from "../../src/claude/bound-session.js";
import { APIError } from "openai";
import type { ConnectClientEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { MICROPHONE_LOST_NOTE } from "../../src/core/microphone-notes.js";
import { rereadVoiceSettings } from "../../src/env-file.js";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import { SurfaceSocket } from "../../src/http/surface-socket.js";
import type { LiveSessionDeps, SidebandClose, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { summarizeCall } from "../../src/observability/call-summary.js";
import type { EmitInput, EventKind, LoggedEvent } from "../../src/observability/events.js";
import { PageSession, type PageSessionEffect } from "../../src/web/page-session.js";
import { AgentVoxServer } from "../../src/server.js";
import { fakeStore, type FakeStore } from "../mailbox/fake-store.js";
import { postJson, postSocketJson, requireSocket } from "./helpers.js";
import { privateHome } from "../support/private-home.js";

/** A sideband that records what the bridge sent and drops once the session asks to close. */
class FakeSideband implements SidebandLike {
  /** The fake transport accepts appends immediately unless a test holds it connecting. */
  isOpen = true;
  readonly #onClose: ((close: SidebandClose) => void)[] = [];
  readonly #messages: ((event: unknown) => void)[] = [];
  readonly sent: ConnectClientEvent[] = [];
  open = true;
  holdClose = false;

  constructor(private readonly failMute: boolean) {}

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    // Only the close channel matters here; TypeScript cannot narrow K across the generic index.
    const l: unknown = listener;
    if (event === "close") this.#onClose.push(l as (close: SidebandClose) => void);
    if (event === "event") this.#messages.push(l as (event: unknown) => void);
  }

  send(event: ConnectClientEvent): void {
    if (this.failMute && event.type === "session.input_audio.mute") throw new Error("sideband is not open");
    this.sent.push(event);
    if (event.type === "session.close" && !this.holdClose) this.close();
  }

  /** Delivers `session.started` from the service, as the sideband does once the session is up. */
  start(): void {
    for (const listener of this.#messages) listener({ type: "session.started", session: { id: "live_started" } });
  }

  /** Delivers a service closure without a person asking to hang up. */
  drop(reason: string): void {
    for (const listener of this.#messages) listener({ type: "session.closed", reason });
  }

  /** Delivers a server event, as the SDK's event channel would. */
  receive(event: unknown): void {
    for (const listener of this.#messages) listener(event);
  }

  /** Loses the socket the way a network failure does: closed, with no `session.closed` before it. */
  lose(close: SidebandClose): void {
    this.open = false;
    for (const l of this.#onClose.splice(0)) l(close);
  }

  close(): void {
    this.lose({ code: 1000, reason: "", unsent: 0 });
  }
}

const P1: SurfaceIdentity = { host: "page", role: "media", id: "p1" };
const P2: SurfaceIdentity = { host: "page", role: "media", id: "p2" };
const BAND: SurfaceIdentity = { host: "claude-code", role: "control", id: "s1" };
/** `vox link`: a one-shot command-line caller with a fresh id per run. */
const LINK_CLI: SurfaceIdentity = { host: "cli", role: "launcher", id: "link-run-1" };
const PHONE: SurfaceIdentity = { host: "phone", role: "remote-media", id: "phone-1" };

let server: AgentVoxServer;
let baseUrl: string;
let sidebands: FakeSideband[];
/** When set, OpenAI's session creation waits for it, holding the call in set-up. */
let creationGate: Promise<void> | null;
/** How many sessions OpenAI was asked to create. */
let createCount: number;
/** Model identifiers sent to OpenAI for session creation. */
let requestedModels: (string | undefined)[];
/** When true, new sidebands throw on a mute. */
let failMute: boolean;
let nextCommandId: number;
/** Every event the bridge emitted, in order. */
let events: EmitInput<EventKind>[];
/** Runs synchronously on each event the bridge emits, so a test can act at an exact point. */
let onEvent: ((event: EmitInput<EventKind>) => void) | null = null;
/** What the injected session resolver does for an id; defaults to "no such session". */
let resolveBound: (sessionId: string) => Promise<BoundSession>;
/** How long a placed call waits for a page before it lapses; long, unless a test shortens it. */
let placementWaitMs: number;

/** A fake messaging token that must never appear in an event. */
const FAKE_TOKEN = "tok-test-not-real";
const FAKE_SOCKET = "/tmp/cc-socks/9999.sock";

function boundSessionFor(sessionId: string, label = "new-proj"): BoundSession {
  return {
    sessionId,
    socketPath: FAKE_SOCKET,
    token: FAKE_TOKEN,
    label,
    cwd: "/x/new-proj",
    interrupt: { kind: "none" },
  };
}

async function startBridge(setupReconnectMs: number, bandless?: { socketDir: string; run: RunCommand; check: (path: string) => Promise<number> }): Promise<void> {
  sidebands = [];
  creationGate = null;
  createCount = 0;
  requestedModels = [];
  failMute = false;
  nextCommandId = 0;
  events = [];
  resolveBound = (sessionId) => Promise.reject(new SessionResolutionError(`No session ${sessionId}.`));
  placementWaitMs = 60_000;
  const deps: LiveSessionDeps = {
    createSession: async (params) => {
      requestedModels.push(params.session.model);
      createCount += 1;
      const id = `live_${String(createCount)}`;
      if (creationGate !== null) await creationGate;
      return { session: { id }, transport: { type: "webrtc", sdp: "v=0 answer" } };
    },
    connect: () => {
      const sideband = new FakeSideband(failMute);
      sidebands.push(sideband);
      return sideband;
    },
  };
  server = new AgentVoxServer({
    config: {
      ...DEFAULT_CONFIG,
      port: 0,
      openBrowser: false,
      openaiApiKey: "test-key-not-real",
      openaiProjectId: "test-project",
    },
    publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
    home: privateHome(),
    liveSessionDeps: deps,
    emit: (event) => {
      events.push(event);
      onEvent?.(event);
    },
    socketValidationSupported: () => Promise.resolve(true),
    validateSessionSocket: () => Promise.resolve(9999),
    ...(bandless === undefined ? { resolveBoundSession: (sessionId: string) => resolveBound(sessionId) }
      : { commands: { run: bandless.run, close: () => Promise.resolve() }, listingSocketDir: bandless.socketDir, validateSessionSocket: bandless.check }),
    placementWaitMs: () => placementWaitMs,
    setupReconnectMs,
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
  });
  baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
}

beforeEach(() => startBridge(250));

afterEach(async () => {
  onEvent = null;
  await server.close();
});

/** Posts one command envelope from `surface`; `id` defaults to a fresh one. */
function send(
  surface: SurfaceIdentity,
  name: string,
  args: unknown = {},
  id = `c${String(++nextCommandId)}`,
  resume?: true,
): Promise<{ status: number; body: unknown }> {
  const placement = server.stateStore.state.call.placement;
  // Normal page submissions carry the ring shown at pickup.
  if (name === "call.start" && typeof args === "object" && args !== null) {
    args = { bindingGeneration: state().session?.bindingGeneration ?? null, ...(placement?.status === "waiting" ? { ring: placement.id } : {}), ...args };
  }
  const body = { surface, command: { type: "command", id, name, args, resume } };
  return name === "call.place" ? postSocketJson(requireSocket(server.socketPath), SURFACE_COMMANDS_PATH, body)
    : postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, body);
}

/** A promise the test resolves, and a gate OpenAI's session creation waits on. */
function holdCreation(): () => void {
  let release!: () => void;
  creationGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    creationGate = null;
    release();
  };
}

/** Waits until `predicate` holds, polling the event loop. */
async function until(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function state(): BridgeState {
  return server.stateStore.state;
}

function mutesSent(sideband: FakeSideband | undefined): number {
  return sideband?.sent.filter((e) => e.type === "session.input_audio.mute").length ?? 0;
}

describe("POST /api/surface/commands", () => {
  it("rejects unknown command arguments without echoing caller-supplied keys", async () => {
    const answer = await send(P1, "call.setMuted", { muted: true, source: "toolbar" });

    expect(answer.body).toMatchObject({ type: "rejected", reason: "invalid-args" });
    expect(answer.body).toHaveProperty("message", "Unexpected command argument keys.");
  });

  it("regression: a silent drop stays visible after the bridge returns to idle", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    sidebands[0]?.drop("connection_lost");
    expect(state().call).toMatchObject({ phase: "idle", dropped: "connection-lost" });
    expect(events.filter((event) => event.kind === "voice.ended")).toHaveLength(1);
    await send(BAND, "call.hangUp");
    expect(state().call.dropped).toBeUndefined();
  });

  // Bug (a call dropped as "disconnected" and the log could not say why): voice.ended recorded only
  // the word "disconnected", dropping the sideband's close code, reason and unsent count.
  it("regression: a sideband lost without session.closed records its close code, reason and unsent count", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    sidebands[0]?.lose({ code: 1006, reason: "", unsent: 2 });
    expect(state().call).toMatchObject({ phase: "idle", dropped: "connection-lost" });
    const ended = events.filter((event) => event.kind === "voice.ended");
    expect(ended).toHaveLength(1);
    expect(ended[0]?.data).toEqual({
      reason: "disconnected",
      sideband: { code: 1006, closeReason: "", unsent: 2 },
      msSinceLastVoiceActivity: null,
    });
    expect(ended[0]?.msg).toBe("voice session ended (disconnected; sideband closed with code 1006)");
  });

  it("records no sideband detail when GPT-Live ended the session itself", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    sidebands[0]?.drop("connection_lost");
    expect(events.find((event) => event.kind === "voice.ended")?.data).toEqual({ reason: "connection_lost" });
  });

  describe("call.reportPeer", () => {
    const peerLogs = () => events.filter((event) => event.kind === "page.peer-state");
    const report = (surface: SurfaceIdentity, connection: string, ice: string) =>
      send(surface, "call.reportPeer", { connection, ice });

    it("logs the page's peer and ICE state with the page and the call it holds, and changes no state", async () => {
      await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
      const before = state();
      const answer = await report(P1, "disconnected", "checking");
      expect(answer.body).toMatchObject({ type: "ack", result: { outcome: "logged" } });
      expect(peerLogs()).toHaveLength(1);
      expect(peerLogs()[0]?.data).toEqual({ connection: "disconnected", ice: "checking" });
      expect(peerLogs()[0]?.ids).toEqual({ surface: "p1", call: "live_1" });
      expect(state()).toEqual(before);
    });

    // Bug (a flapping peer could write log entries without limit): the bridge bounds them itself.
    it("regression: a report identical to the surface's previous one is answered repeat and not logged", async () => {
      await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
      await report(P1, "connected", "connected");
      const again = await report(P1, "connected", "connected");
      expect(again.body).toMatchObject({ type: "ack", result: { outcome: "repeat" } });
      expect(peerLogs()).toHaveLength(1);
      expect((await report(P1, "disconnected", "connected")).body).toMatchObject({ result: { outcome: "logged" } });
      expect(peerLogs()).toHaveLength(2);
    });

    it("regression: at most 100 reports are logged per call, the cap is logged once, and the rest are answered limit", async () => {
      await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
      let last: { body: unknown } | undefined;
      // Alternating states never repeat the previous report, so only the cap can stop them.
      for (let i = 0; i < 130; i += 1) last = await report(P1, i % 2 === 0 ? "connected" : "disconnected", "connected");
      expect(peerLogs()).toHaveLength(100);
      expect(last?.body).toMatchObject({ type: "ack", result: { outcome: "limit" } });
      const capped = events.filter((event) => event.kind === "page.peer-reports-limited");
      expect(capped).toHaveLength(1);
      expect(capped[0]?.data).toEqual({ limit: 100 });
      // The page's reports add no dispatcher lines either: the log's growth is bounded as a whole.
      expect(events.filter((event) => event.kind === "surface.command" && event.msg.includes("call.reportPeer"))).toEqual([]);
      expect(events.filter((event) => event.kind === "surface.ack" && event.msg.includes("call.reportPeer"))).toEqual([]);
    });

    // Bug (the cap could be bypassed): a page holding the call and another holding none, reporting
    // alternately, kept resetting the limiter, so every report was logged.
    it("regression: two pages reporting alternately cannot get past the cap", async () => {
      await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
      for (let i = 0; i < 150; i += 1) {
        const states = i % 2 === 0 ? "connected" : "disconnected";
        await report(P1, states, "connected");
        await report(P2, states, "connected");
      }
      expect(peerLogs().filter((event) => event.ids?.surface === "p1")).toHaveLength(100);
      expect(peerLogs().filter((event) => event.ids?.surface === "p2")).toHaveLength(100);
      expect(events.filter((event) => event.kind === "page.peer-reports-limited")).toHaveLength(2);
    });

    it("counts afresh for the next call", async () => {
      await send(P1, "call.start", { sdpOffer: "v=0 first\r\n" });
      for (let i = 0; i < 120; i += 1) await report(P1, i % 2 === 0 ? "connected" : "disconnected", "new");
      await send(P1, "call.start", { sdpOffer: "v=0 second\r\n" });
      expect((await report(P1, "connected", "new")).body).toMatchObject({ result: { outcome: "logged" } });
    });

    // Bug (ids.call named the live call for any page): a page that does not hold the call is not
    // given its id.
    it("regression: a page that holds no call is logged without the other page's call id", async () => {
      await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
      await report(P2, "failed", "failed");
      const second = peerLogs().find((event) => event.ids?.surface === "p2");
      expect(second?.ids).toEqual({ surface: "p2" });
      expect(second?.ids?.call).toBeUndefined();
    });

    it("rejects a state the browser has no name for", async () => {
      const answer = await report(P1, "melting", "checking");
      expect(answer.body).toMatchObject({ type: "rejected", reason: "invalid-args" });
      expect(peerLogs()).toHaveLength(0);
    });

    it("is for the laptop page only: the band and the phone are refused", async () => {
      for (const surface of [BAND, PHONE]) {
        const answer = await report(surface, "failed", "failed");
        expect(answer.body).toMatchObject({ type: "rejected", reason: "not-allowed" });
      }
      expect(peerLogs()).toHaveLength(0);
    });
  });

  describe("voice.ended sideband detail", () => {
    it("records how long the call had been quiet when the sideband was lost", async () => {
      const now = vi.spyOn(Date, "now");
      try {
        await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
        now.mockReturnValue(1_000_000);
        sidebands[0]?.receive({ type: "session.output_transcript.delta", event_id: "o1", delta: "ok. ", start_ms: 0, end_ms: 100 });
        now.mockReturnValue(1_004_200);
        sidebands[0]?.lose({ code: 1006, reason: "", unsent: 0 });
        expect(events.find((event) => event.kind === "voice.ended")?.data).toMatchObject({
          reason: "disconnected",
          msSinceLastVoiceActivity: 4200,
        });
      } finally {
        now.mockRestore();
      }
    });

    it("records null when nobody had spoken", async () => {
      await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
      sidebands[0]?.lose({ code: 1006, reason: "", unsent: 0 });
      expect(events.find((event) => event.kind === "voice.ended")?.data).toMatchObject({ msSinceLastVoiceActivity: null });
    });

    it("keeps no more than the protocol's 123 bytes of the close reason", async () => {
      await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
      sidebands[0]?.lose({ code: 4000, reason: "é".repeat(200), unsent: 0 });
      const data = events.find((event) => event.kind === "voice.ended")?.data as { sideband: { closeReason: string } };
      expect(Buffer.byteLength(data.sideband.closeReason)).toBeLessThanOrEqual(123);
      expect(data.sideband.closeReason.length).toBeGreaterThan(0);
    });
  });

  for (const [reason, expected] of [["expired", "expired"], ["future_reason", "unknown"], ["close_requested", null]] as const) {
    it(`classifies a service closure ${reason} in the user's terms`, async () => {
      await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
      sidebands[0]?.drop(reason);
      expect(state().call.phase).toBe("idle");
      expect(state().call.dropped ?? null).toBe(expected);
    });
  }

  it("ends a call using an unknown reason when the service does not provide a string", async () => {
    expect((await send(P1, "call.start", { sdpOffer: "v=0 offer" })).body).toMatchObject({ type: "ack" });
    sidebands[0]?.receive({ type: "session.closed", reason: null });
    expect(state().call).toMatchObject({ phase: "idle", dropped: "unknown" });
    expect(events).toContainEqual(expect.objectContaining({
      kind: "voice.closed",
      data: { reason: "unknown" },
    }));
  });

  it("a person's hang-up produces no drop warning even if the sideband disconnects", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    await send(BAND, "call.hangUp");
    expect(state().call.dropped).toBeUndefined();
  });

  it("regression: intentionally replacing a call never publishes a false drop", async () => {
    const drops: string[] = [];
    const unsubscribe = server.stateStore.subscribe(({ state }) => {
      if (state.call.dropped !== undefined) drops.push(state.call.dropped);
    });
    try {
      expect((await send(P1, "call.start", { sdpOffer: "v=0 first-offer" })).body).toMatchObject({ type: "ack" });
      // The fake service answers session.close by disconnecting, without session.closed.
      expect((await send(P2, "call.start", { sdpOffer: "v=0 second-offer" })).body).toMatchObject({ type: "ack" });
      expect(state().call).toEqual({ phase: "live", media: "laptop", placement: null, tokenGeneration: 2 });
      expect(drops).toEqual([]);
      expect(events.filter((event) => event.kind === "call.replaced")).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });

  it("clears a drop when the next call starts", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    sidebands[0]?.drop("expired");
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    expect(state().call.dropped).toBeUndefined();
  });

  for (const action of ["session.bind", "call.place"] as const) {
    it(`clears the drop on ${action}`, async () => {
      resolveBound = (sessionId) => Promise.resolve(boundSessionFor(sessionId));
      await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
      sidebands[0]?.drop("connection_lost");
      expect(state().call.dropped).toBe("connection-lost");
      expect((await send(BAND, action, { sessionId: "s-a" })).body).toMatchObject({ type: "ack" });
      expect(state().call.dropped).toBeUndefined();
    });
  }

  it("keeps strict older polling clients compatible and sends drop state only to opted-in clients", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    sidebands[0]?.drop("connection_lost");
    const url = `${baseUrl}/api/surface/snapshot?host=claude-code&role=control&surfaceId=compat`;
    const old = await (await fetch(url)).json() as { state: BridgeState };
    expect(old.state.call).toEqual({ phase: "idle", media: null, placement: null });
    const current = await (await fetch(url, { headers: { "x-agentvox-call-drop": "1" } })).json() as { state: BridgeState };
    expect(current.state.call.dropped).toBe("connection-lost");
  });

  it("requests GPT-Live-1.1 from OpenAI when starting a call with the default config", async () => {
    const res = await send(P1, "call.start", { sdpOffer: "v=0 offer" });
    expect(res.body).toMatchObject({ type: "ack" });
    expect(requestedModels).toEqual(["gpt-live-1.1"]);
  });

  it("starts a call: an ack carrying the SDP answer, and the bridge shows the call", async () => {
    const res = await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ type: "ack", commandId: "c1", rev: server.stateStore.rev - 1, result: { sdpAnswer: "v=0 answer" } });
    expect(state().call).toEqual({ phase: "live", media: "laptop", placement: null, tokenGeneration: 1 });
  });

  it("mutes the live call once, even when the same command is posted twice", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    const first = await send(P1, "call.setMuted", { muted: true }, "mute-1");
    expect(first).toEqual({ status: 200, body: { type: "ack", commandId: "mute-1", rev: server.stateStore.rev } });
    expect(state().muted).toBe(true);
    expect(mutesSent(sidebands[0])).toBe(1);
    const again = await send(P1, "call.setMuted", { muted: true }, "mute-1");
    expect(again).toEqual(first);
    expect(mutesSent(sidebands[0])).toBe(1);
  });

  it("refuses a hang-up from a page that does not hold the call, and keeps the call up", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    const res = await send(P2, "call.hangUp");
    expect(res.body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect(state().call.phase).toBe("live");
    expect(sidebands[0]?.open).toBe(true);
  });

  function disconnectingStart(surface: SurfaceIdentity, id: string): () => Promise<void> {
    const body = JSON.stringify({
      surface, command: { type: "command", id, name: "call.start", args: { bindingGeneration: state().session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" } },
    });
    const req = request(`${baseUrl}${SURFACE_COMMANDS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl, "content-length": Buffer.byteLength(body) },
      agent: false,
    });
    // Destroying an unanswered request can emit ECONNRESET.
    req.on("error", () => undefined);
    const closed = new Promise<void>((resolve) => { req.once("close", resolve); });
    req.end(body);
    return () => {
      req.destroy();
      return closed;
    };
  }

  const offer = { sdpOffer: "v=0 offer" };
  const lostConnection = "The connection to Agent Vox dropped while the call was being set up. Start the call again.";

  it("delivers an HTTP answer to a same-page repost inside the reconnect window", async () => {
    await server.close();
    await startBridge(5_000);
    const release = holdCreation();
    const disconnect = disconnectingStart(P1, "resume");
    const responseEvents = vi.spyOn(ServerResponse.prototype, "emit");
    try {
      await until(() => createCount === 1, "the HTTP set-up to reach OpenAI");
      await disconnect();
      await until(() => responseEvents.mock.calls.some(([event]) => event === "close"), "the bridge to see the HTTP response close");
      const repost = send(P1, "call.start", offer, "resume", true);
      release();
      expect((await repost).body).toMatchObject({ type: "ack", commandId: "resume", result: { sdpAnswer: "v=0 answer" } });
      expect(state().call.phase).toBe("live");
      expect(createCount).toBe(1);
      expect(sidebands[0]?.open).toBe(true);
    } finally {
      responseEvents.mockRestore();
      await disconnect();
      release();
    }
  });

  it.each([250, 0])("expires a disconnected HTTP start with a %i ms reconnect window", async (window) => {
    if (window === 0) {
      await server.close();
      await startBridge(0);
    }
    const release = holdCreation();
    const disconnect = disconnectingStart(P1, "abandoned");
    const responseEvents = vi.spyOn(ServerResponse.prototype, "emit");
    try {
      await until(() => createCount === 1, "the HTTP set-up to reach OpenAI");
      expect(state().call.phase).toBe("connecting");
      await disconnect();
      await until(() => responseEvents.mock.calls.some(([event]) => event === "close"), "the bridge to see the HTTP response close");
      expect(state().call.phase).toBe(window === 0 ? "idle" : "connecting");
      await until(() => state().call.phase === "idle", "the disconnected start to expire");
      expect(sidebands).toHaveLength(0);
      release();
      await until(() => sidebands[0]?.open === false, "the abandoned session to close");
      expect((await send(P1, "call.start", offer, "abandoned", true)).body).toEqual({
        type: "rejected", commandId: "abandoned", reason: "not-allowed-now", message: lostConnection,
      });
      expect(createCount).toBe(1);
      expect(state().call.phase).toBe("idle");
    } finally {
      responseEvents.mockRestore();
      await disconnect();
      release();
    }
  });

  it("keeps HTTP starts with matching command IDs separate across pages", async () => {
    const release = holdCreation();
    const disconnect = disconnectingStart(P1, "shared");
    try {
      await until(() => createCount === 1, "the first HTTP set-up to reach OpenAI");
      await disconnect();
      const other = send(P2, "call.start", offer, "shared");
      await until(() => events.some((event) => event.kind === "surface.command" && event.ids?.surface === P2.id), "the other page to send its start");
      release();
      expect((await other).body).toMatchObject({ type: "ack", commandId: "shared", result: { sdpAnswer: "v=0 answer" } });
      expect(createCount).toBe(2);
      expect(sidebands.map((sideband) => sideband.open)).toEqual([false, true]);
      expect((await send(P1, "call.start", offer, "shared", true)).body).toEqual({
        type: "rejected", commandId: "shared", reason: "not-allowed-now", message: lostConnection,
      });
    } finally {
      await disconnect();
      release();
    }
  });

  it("settles a still-open HTTP request when a same-page repost takes over", async () => {
    const release = holdCreation();
    try {
      const original = send(P1, "call.start", offer, "takeover");
      await until(() => createCount === 1, "the first HTTP set-up to reach OpenAI");
      const repost = send(P1, "call.start", offer, "takeover", true);
      expect((await original).body).toEqual({
        type: "rejected", commandId: "takeover", reason: "not-allowed-now", message: lostConnection,
      });
      release();
      expect((await repost).body).toMatchObject({ type: "ack", result: { sdpAnswer: "v=0 answer" } });
      expect(createCount).toBe(1);
    } finally {
      release();
    }
  });

  it("settles a pending HTTP request during shutdown even if provider creation is gated", async () => {
    const release = holdCreation();
    let shutdown: Promise<void> | undefined;
    try {
      const pending = send(P1, "call.start", offer, "stopping");
      await until(() => createCount === 1, "the HTTP set-up to reach OpenAI");
      shutdown = server.close();
      expect((await pending).body).toEqual({
        type: "rejected", commandId: "stopping", reason: "not-allowed-now", message: lostConnection,
      });
      expect(sidebands).toHaveLength(0);
    } finally {
      release();
    }
    await shutdown;
    expect(sidebands[0]?.sent).toContainEqual(expect.objectContaining({ type: "session.close" }));
    expect(sidebands[0]?.open).toBe(false);
  });

  it("refuses a pending replacement during shutdown while the previous session is still closing", async () => {
    await send(P1, "call.start", offer);
    const previous = sidebands[0];
    if (previous === undefined) throw new Error("missing previous session");
    previous.holdClose = true;
    let shutdown: Promise<void> | undefined;
    const pending = send(P2, "call.start", offer, "stopping-replacement");
    try {
      await until(() => previous.sent.some((event) => event.type === "session.close"), "replacement to start closing the previous session");
      shutdown = server.close();
      expect((await pending).body).toEqual({
        type: "rejected", commandId: "stopping-replacement", reason: "not-allowed-now", message: lostConnection,
      });
      expect(previous.open).toBe(true);
      expect(createCount).toBe(1);
    } finally {
      previous.close();
      await shutdown;
    }
  });

  it("settles shutdown and an HTTP request with the SDP write still held", async () => {
    let holdResponse!: (response: ServerResponse) => void;
    const atWrite = new Promise<ServerResponse>((resolve) => { holdResponse = resolve; });
    const end = vi.spyOn(ServerResponse.prototype, "end").mockImplementationOnce(function (this: ServerResponse) {
      holdResponse(this);
      return this;
    });
    const pending = send(P1, "call.start", offer, "held-on-shutdown").catch((error: unknown) => error);
    const response = await atWrite;
    try {
      expect(response.writableFinished).toBe(false);
      const shutdown = server.close();
      let settled = false;
      void shutdown.then(() => { settled = true; });
      await until(() => settled, "shutdown with the response write still held");
      expect(await pending).toBeInstanceOf(Error);
      expect(response.destroyed).toBe(true);
      expect(response.writableFinished).toBe(false);
      expect(sidebands[0]?.open).toBe(false);
    } finally {
      end.mockRestore();
      response.destroy();
    }
  });

  it("does not mark the previous call's summary page-lost when its replacement expires", async () => {
    await send(P1, "call.start", offer);
    const previous = sidebands[0];
    if (previous === undefined) throw new Error("missing previous session");
    previous.holdClose = true;
    const disconnect = disconnectingStart(P2, "lost-replacement");
    try {
      await until(() => previous.sent.some((event) => event.type === "session.close"), "replacement to start closing the previous session");
      await disconnect();
      await until(() => events.some((event) => event.kind === "call.ended" && event.ids?.surface === P2.id), "the replacement to expire");
      expect(createCount).toBe(1);
      expect(previous.open).toBe(true);
      expect.soft(events.filter((event) => event.kind === "call.ended" || event.kind === "call.page-gone"))
        .toMatchObject([{ ids: { surface: P2.id } }, { ids: { surface: P2.id } }]);
      expect.soft(events.filter((event) => event.kind === "call.ended" || event.kind === "call.page-gone")
        .map((event) => event.ids?.call)).toEqual([undefined, undefined]);
      previous.close();
      const run = server.stateStore.run;
      const logged: LoggedEvent[] = events.map(({ ids, ...event }, seq) => ({
        ...event, ...ids, v: 1, run, seq, ts: "2026-01-01T00:00:00.000Z",
      }));
      expect(summarizeCall(logged, run, "live_1").drop).toEqual({ dropped: false, reason: null });
    } finally {
      previous.close();
      await disconnect();
    }
  });

  it.each(["abandon", "pagehide", "replace", "deliver"] as const)("handles a promoted HTTP answer held before the write (%s)", async (scenario) => {
    const replace = scenario === "replace";
    let now = 0;
    const waiting = new PageSession({ now: () => now });
    waiting.handle({ type: "loaded", remote: false, linkSpent: false });
    const effects: PageSessionEffect[] = [];
    const phases: BridgeState["call"]["phase"][] = [];
    const unsubscribe = server.stateStore.subscribe(({ state, rev, run }) => {
      phases.push(state.call.phase);
      effects.push(...waiting.handle({ type: "state", state, rev, run }));
    });
    let holdResponse!: (response: ServerResponse) => void;
    const atWrite = new Promise<ServerResponse>((resolve) => { holdResponse = resolve; });
    let finishResponse: (() => void) | undefined;
    const end = vi.spyOn(ServerResponse.prototype, "end").mockImplementationOnce(function (this: ServerResponse, ...args) {
      finishResponse = () => { this.end(...args); };
      holdResponse(this);
      return this;
    });
    const broadcast = vi.spyOn(SurfaceSocket.prototype, "broadcastEvent");
    const controller = new AbortController();
    const start = fetch(`${baseUrl}${SURFACE_COMMANDS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl, connection: "close" },
      body: JSON.stringify({
        surface: P1,
        command: { type: "command", id: "unfinished", name: "call.start", args: { bindingGeneration: state().session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" } },
      }),
      signal: controller.signal,
    });
    const result = start.catch((error: unknown) => error);
    try {
      const response = await atWrite;
      end.mockRestore();
      expect(response.writableFinished).toBe(false);
      expect.soft(state().call.phase).toBe("connecting");
      expect.soft(effects).toEqual([{ kind: "show-duplicate" }]);
      now = 4_000;
      if (scenario === "deliver") {
        // Hold the actual JSON body and headers, then let Node finish the original response.
        finishResponse?.();
        const delivered = await result;
        expect(delivered).toBeInstanceOf(Response);
        if (!(delivered instanceof Response)) throw new Error("the held response failed");
        expect(await delivered.json()).toMatchObject({ type: "ack", result: { sdpAnswer: "v=0 answer" } });
        await until(() => state().call.phase === "live", "the written answer to establish the call");
        await send(P1, "call.hangUp");
        expect(effects).toEqual([
          { kind: "show-duplicate" }, { kind: "leave-duplicate" },
          { kind: "close-tab", message: "The call ended in the other tab. You can close this tab." },
        ]);
        return;
      }
      const closed = new Promise<void>((resolve) => { response.once("close", resolve); });
      if (replace) {
        const replacement = await postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, {
          surface: P1,
          command: { type: "command", id: "replacement", name: "call.start", args: { bindingGeneration: state().session?.bindingGeneration ?? null, sdpOffer: "v=0 replacement" } },
        }, { connection: "close" });
        expect(replacement.body).toMatchObject({ type: "ack" });
        expect(sidebands[0]?.open).toBe(false);
      }
      if (scenario === "pagehide") {
        // The departing page attempts a keepalive hang-up before the answer socket closes.
        expect((await send(P1, "call.hangUp")).body).toMatchObject({ type: "ack" });
        expect.soft(broadcast).not.toHaveBeenCalledWith({ kind: "call.ended", by: "page" });
      }
      if (scenario === "abandon") {
        controller.abort();
        expect(await result).toMatchObject({ name: "AbortError" });
      } else {
        expect(await result).toBeInstanceOf(Error);
      }
      await closed;
      if (replace) {
        expect(state().call.phase).toBe("live");
        expect(sidebands[1]?.open).toBe(true);
      } else {
        await until(() => state().call.phase === "idle", "the promoted call to end");
        expect(sidebands[0]?.open).toBe(false);
        expect.soft(phases).not.toContain("live");
        expect.soft(effects).toEqual([{ kind: "show-duplicate" }, { kind: "leave-duplicate" }]);
      }
      expect.soft((await send(P1, "call.start", { sdpOffer: "v=0 offer" }, "unfinished")).body).toEqual({
        type: "rejected",
        commandId: "unfinished",
        reason: "not-allowed-now",
        message: "The connection to Agent Vox dropped while the call was being set up. Start the call again.",
      });
      expect(createCount).toBe(replace ? 2 : 1);
      expect(state().call.phase).toBe(replace ? "live" : "idle");
      expect(broadcast).not.toHaveBeenCalledWith({ kind: "call.ended", by: "page-lost" });
    } finally {
      unsubscribe();
      end.mockRestore();
      broadcast.mockRestore();
      controller.abort();
    }
  });

  it("refuses the original HTTP start when the terminal hangs up before its SDP write", async () => {
    // The hang-up lands after the session opened and before the request is answered: the bridge
    // voids the answer, and the request must still get one rather than hang open.
    onEvent = (event) => {
      if (event.kind === "surface.ack" && event.ids?.command === "voided") void server.endVoice();
    };
    const res = await send(P1, "call.start", { sdpOffer: "v=0 offer" }, "voided");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ type: "rejected", commandId: "voided", reason: "not-allowed-now", message: lostConnection });
    expect((await send(P2, "call.start", offer, "replacement")).body).toMatchObject({ type: "ack" });
    expect((await send(P1, "call.start", offer, "voided")).body).toEqual(res.body);
    expect(state().call.phase).toBe("live");
    expect(sidebands.map((sideband) => sideband.open)).toEqual([false, true]);
  });

  it("does not establish a call when the router finishes a fallback response after an SDP write throws", async () => {
    const writeHead = vi.spyOn(ServerResponse.prototype, "writeHead").mockImplementationOnce(() => {
      throw new Error("synthetic SDP write failure");
    });
    const phases: BridgeState["call"]["phase"][] = [];
    const unsubscribe = server.stateStore.subscribe(({ state }) => { phases.push(state.call.phase); });
    const offer = { sdpOffer: "v=0 offer" };
    try {
      expect((await send(P1, "call.start", offer, "failed-write")).status).toBe(500);
      await until(() => state().call.phase === "idle", "the failed answer write to close its call");
      expect(phases).not.toContain("live");
      expect(sidebands[0]?.open).toBe(false);
      expect((await send(P1, "call.start", offer, "failed-write")).body).toMatchObject({
        type: "rejected", reason: "not-allowed-now",
      });
      expect(createCount).toBe(1);
    } finally {
      unsubscribe();
      writeHead.mockRestore();
    }
  });

  it("lets the latest start win while an earlier set-up is still pending", async () => {
    const release = holdCreation();
    const fromP1 = send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    await until(() => createCount === 1, "p1's set-up to reach OpenAI");
    expect(state().call.phase).toBe("connecting");
    const fromP2 = send(P2, "call.start", { sdpOffer: "v=0 offer\r\n" });
    release();
    const [a, b] = await Promise.all([fromP1, fromP2]);
    expect(a.body).toMatchObject({ type: "ack", result: { sdpAnswer: "v=0 answer" } });
    expect(b.body).toMatchObject({ type: "ack", result: { sdpAnswer: "v=0 answer" } });
    expect((await send(P1, "call.hangUp")).body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect((await send(P2, "call.hangUp")).body).toMatchObject({ type: "ack" });
  });

  it("C3 (provisional): acks a mute with no call up, without changing state or reaching the voice model", async () => {
    const revBefore = server.stateStore.rev;
    const res = await send(P1, "call.setMuted", { muted: true });
    expect(res.body).toEqual({ type: "ack", commandId: "c1", rev: revBefore });
    expect(state().muted).toBe(false);
    expect(sidebands).toHaveLength(0);
    // The mute does not linger for the next call either.
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    expect(state().muted).toBe(false);
    expect(mutesSent(sidebands[0])).toBe(0);
  });

  it("C7: a hang-up while connecting cancels the set-up, and a later start still works", async () => {
    const release = holdCreation();
    const start = send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    await until(() => createCount === 1, "p1's set-up to reach OpenAI");
    const hangUp = await send(BAND, "call.hangUp");
    expect(hangUp.body).toMatchObject({ type: "ack" });
    expect(state().call.phase).toBe("idle");
    release();
    expect((await start).body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect(sidebands[0]?.open).toBe(false);
    expect(state().call).toEqual({ phase: "idle", media: null, placement: null, tokenGeneration: 0 });
    const again = await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    expect(again.body).toMatchObject({ type: "ack", result: { sdpAnswer: "v=0 answer" } });
    expect(state().call.phase).toBe("live");
  });

  it("never refuses the mic holder's mute while its call connects, and applies it once the call is live", async () => {
    const release = holdCreation();
    const start = send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    await until(() => createCount === 1, "p1's set-up to reach OpenAI");
    const mute = await send(P1, "call.setMuted", { muted: true });
    expect(mute.body).toMatchObject({ type: "ack" });
    expect(state()).toMatchObject({ call: { phase: "connecting" }, muted: true });
    release();
    expect((await start).body).toMatchObject({ type: "ack" });
    expect(state()).toMatchObject({ call: { phase: "live" }, muted: true });
    expect(mutesSent(sidebands[0])).toBe(1);
  });

  it("records the mic holder's mute even when mirroring it to the voice model fails", async () => {
    failMute = true;
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    const mute = await send(P1, "call.setMuted", { muted: true });
    expect(mute.body).toMatchObject({ type: "ack" });
    expect(state().muted).toBe(true);
  });

  it("the voice model hears an unmute only once the bridge records it", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    await send(P1, "call.setMuted", { muted: true });
    const unmutes = (): number => sidebands[0]?.sent.filter((e) => e.type === "session.input_audio.unmute").length ?? 0;
    // The page has unmuted its mic, but its sync has not reached the bridge: the model stays muted.
    expect(mutesSent(sidebands[0])).toBe(1);
    expect(unmutes()).toBe(0);
    await send(P1, "call.setMuted", { muted: false });
    expect(unmutes()).toBe(1);
    expect(state().muted).toBe(false);
  });

  it("takes a mute from another surface while the call is live", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    const mute = await send(BAND, "call.setMuted", { muted: true });
    expect(mute.body).toMatchObject({ type: "ack" });
    expect(state().muted).toBe(true);
    expect(mutesSent(sidebands[0])).toBe(1);
  });

  it("answers 400 to a body that is not { surface, command }", async () => {
    const res = await postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, {
      command: { type: "command", id: "c1", name: "call.hangUp", args: {} },
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: expect.any(String) as unknown });
  });

  it("regression: an oversized command name is rejected before dispatch instead of being retained", async () => {
    const oversizedName = "x".repeat(129);
    const oversized = await send(BAND, oversizedName, {}, "oversized");
    expect(oversized.status).toBe(400);
    expect(oversized.body).toMatchObject({ error: expect.any(String) as unknown });
    const error = (oversized.body as { error: string }).error;
    expect(error.length).toBeLessThanOrEqual(512);
    expect(error).toContain("<=128");
    expect(error).not.toContain(oversizedName);
    expect(events.filter((event) => event.kind === "surface.command" || event.kind === "surface.rejected")).toEqual([]);

    const ordinary = await send(BAND, "call.unknown", {}, "ordinary");
    expect(ordinary).toEqual({
      status: 200,
      body: {
        type: "rejected",
        commandId: "ordinary",
        reason: "unknown-command",
        message: 'There is no command named "call.unknown".',
      },
    });
  });

  it("answers 400 to a body that is not JSON", async () => {
    const res = await postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, "{not json");
    expect(res.status).toBe(400);
  });

  it("answers 403 to a cross-site page", async () => {
    const res = await postJson(
      `${baseUrl}${SURFACE_COMMANDS_PATH}`,
      { surface: P1, command: { type: "command", id: "c1", name: "call.hangUp", args: {} } },
      { origin: "https://evil.example" },
    );
    expect(res.status).toBe(403);
  });

  it("answers a disallowed command with a rejected envelope, not an HTTP error", async () => {
    const res = await send(BAND, "remoteLink.mint");
    expect(res).toEqual({
      status: 200,
      body: { type: "rejected", commandId: "c1", reason: "not-allowed", message: expect.any(String) as unknown },
    });
  });

  it("refuses remoteLink.mint as unavailable when remote links are not configured", async () => {
    const res = await send(P1, "remoteLink.mint");
    expect(res.body).toMatchObject({ type: "rejected", reason: "unavailable" });
  });

  it("refuses a launcher's remoteLink.mint as unavailable, not not-allowed, when remote links are not configured", async () => {
    const res = await send(LINK_CLI, "remoteLink.mint");
    expect(res).toEqual({
      status: 200,
      body: { type: "rejected", commandId: "c1", reason: "unavailable", message: expect.any(String) as unknown },
    });
  });
});

/**
 * `remoteLink.mint` from `vox link` on a bridge with remote links configured: the real mailbox
 * service, with only the S3 store replaced by the in-memory fake.
 */
describe("POST /api/surface/commands with remote links configured", () => {
  let linkServer: AgentVoxServer;
  let linkBaseUrl: string;
  let store: FakeStore;
  /** Every event the bridge emitted, as its sink received it. */
  let logged: EmitInput<EventKind>[];

  beforeEach(async () => {
    store = fakeStore();
    logged = [];
    const publicDir = mkdtempSync(join(tmpdir(), "agentvox-public-"));
    writeFileSync(join(publicDir, "remote.html"), "<!doctype html><html><head></head><body></body></html>");
    linkServer = new AgentVoxServer({
      config: {
        ...DEFAULT_CONFIG,
        port: 0,
        openBrowser: false,
        openaiApiKey: "test-key-not-real",
        openaiProjectId: "test-project",
        mailbox: { bucket: "fake-bucket-not-real", region: "us-test-1" },
      },
      publicDir,
      home: privateHome(),
      mailboxStore: store.store,
      emit: (event) => {
        logged.push(event);
      },
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    linkBaseUrl = `http://127.0.0.1:${String(await linkServer.listen())}`;
  });

  afterEach(async () => {
    await linkServer.close();
  });

  function mint(surface: SurfaceIdentity, id: string): Promise<{ status: number; body: unknown }> {
    return postJson(`${linkBaseUrl}${SURFACE_COMMANDS_PATH}`, {
      surface,
      command: { type: "command", id, name: "remoteLink.mint", args: {} },
    });
  }

  it("acks a launcher's mint with the link, its id and expiry, and publishes only the id and expiry", async () => {
    const res = await mint(LINK_CLI, "mint-1");

    expect(res.status).toBe(200);
    const body = res.body as { type: string; commandId: string; result: { id: string; link: string; expiresAt: string } };
    expect(body).toMatchObject({ type: "ack", commandId: "mint-1" });
    // The link is the presigned page URL with the key in its fragment (docs/phone-link.md).
    const link = new URL(body.result.link);
    expect(link.origin).toBe("https://fake.s3");
    expect(link.hash.startsWith("#m=")).toBe(true);
    expect(store.objects.size).toBeGreaterThan(0);
    // State carries `{ id, expiresAt }` and never the link (design, "Commands").
    expect(linkServer.stateStore.state.remoteLink).toEqual({ id: body.result.id, expiresAt: body.result.expiresAt });
  });

  it("never lets the minted link or its key reach an event (review focus 2)", async () => {
    const res = await mint(LINK_CLI, "mint-1");
    const { link } = (res.body as { result: { link: string } }).result;
    const key = new URL(link).hash.slice("#m=".length);
    expect(key.length).toBeGreaterThan(0);

    const kinds = logged.map((e) => e.kind);
    expect(kinds).toContain("surface.command");
    expect(kinds).toContain("surface.ack");
    const everything = JSON.stringify(logged);
    expect(everything).not.toContain(key);
    expect(everything).not.toContain(link);
  });

  it("still refuses a mint from the band (control) or the phone (remote-media) as not-allowed", async () => {
    expect((await mint(BAND, "mint-band")).body).toMatchObject({ type: "rejected", reason: "not-allowed" });
    expect((await mint(PHONE, "mint-phone")).body).toMatchObject({ type: "rejected", reason: "not-allowed" });
    expect(store.objects.size).toBe(0);
  });
});

describe("the bridge state the server publishes", () => {
  it("starts idle and unbound once its TCP listener is published", () => {
    expect(server.stateStore.rev).toBe(1);
    expect(state()).toEqual({
      tcp: "listening",
      call: { phase: "idle", media: null, placement: null, tokenGeneration: 0 },
      muted: false,
      session: null,
      agent: { requests: [], lastEnded: null, movedFrom: null },
      permission: null,
      remoteLink: null,
      features: { remoteLinks: false, voice: { missing: [] } },
    });
  });

  it("returns to idle when the call ends", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    await send(P1, "call.hangUp");
    expect(state().call).toEqual({ phase: "idle", media: null, placement: null, tokenGeneration: 1 });
  });
});

describe("POST /api/surface/commands: session.bind (a surface binds the bridge to a session)", () => {
  it("does not run a session listing when a surface names an unreported session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vox-listing-"));
    const stub = join(dir, "claude");
    writeFileSync(stub, "#!/bin/sh\nprintf 'private non-json text'\n", { mode: 0o755 });
    const bridge = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
      publicDir: dir,
      home: privateHome(),
      commands: { run: (_file, args) => execRunCommand(stub, args), close: () => Promise.resolve() },
    });
    try {
      const port = await bridge.listen();
      const res = await postJson(`http://127.0.0.1:${String(port)}${SURFACE_COMMANDS_PATH}`, {
        surface: BAND, command: { type: "command", id: "bad-list", name: "session.bind", args: { sessionId: "s-new" } },
      });
      expect(res.body).toMatchObject({ type: "rejected", reason: "not-allowed-now", message: "Can't find this session. Press Call in the session you want." });
    } finally {
      await bridge.close();
    }
  });

  it("binds the resolved session, acks at the revision that shows it, and records one session.bound with the surface id", async () => {
    resolveBound = (id) => Promise.resolve(boundSessionFor(id));
    const res = await send(BAND, "session.bind", { sessionId: "s-new" }, "bind-1");
    expect(res).toEqual({ status: 200, body: { type: "ack", commandId: "bind-1", rev: server.stateStore.rev } });
    expect(state().session?.id).toBe("s-new");
    const bound = events.filter((e) => e.kind === "session.bound");
    expect(bound).toHaveLength(1);
    expect(bound[0]?.ids?.surface).toBe(BAND.id);
  });

  it("refuses a session that is gone as not-allowed-now and keeps the old binding", async () => {
    server.bindSession(boundSessionFor("s-old"));
    const before = server.stateStore.rev;
    const res = await send(BAND, "session.bind", { sessionId: "s-gone" });
    expect(res.body).toMatchObject({ type: "rejected", reason: "not-allowed-now", message: "No session s-gone." });
    expect(state().session?.id).toBe("s-old");
    expect(server.stateStore.rev).toBe(before);
  });

  it("answers failed, not not-allowed-now, for an unexpected resolution error", async () => {
    resolveBound = () => Promise.reject(new Error("claude agents crashed"));
    const res = await send(BAND, "session.bind", { sessionId: "s-new" });
    expect(res.body).toMatchObject({ type: "rejected", reason: "failed" });
  });

  it("refuses the phone as not-allowed without resolving anything", async () => {
    let resolved = false;
    resolveBound = (id) => {
      resolved = true;
      return Promise.resolve(boundSessionFor(id));
    };
    const res = await send(PHONE, "session.bind", { sessionId: "s-new" });
    expect(res.body).toMatchObject({ type: "rejected", reason: "not-allowed" });
    expect(resolved).toBe(false);
  });

  it("still lets a launcher bind while no call is up, as an older /agentvox:vox does", async () => {
    resolveBound = (id) => Promise.resolve(boundSessionFor(id));
    const res = await send(LINK_CLI, "session.bind", { sessionId: "s-new" });
    expect(res.body).toMatchObject({ type: "ack" });
    expect(state().session?.id).toBe("s-new");
  });

  it("puts neither the messaging token nor the socket path in any event, nor in the ack", async () => {
    resolveBound = (id) => Promise.resolve(boundSessionFor(id));
    const res = await send(BAND, "session.bind", { sessionId: "s-new" });
    const everything = JSON.stringify([events, res.body, state()]);
    expect(everything).not.toContain(FAKE_TOKEN);
    expect(everything).not.toContain(FAKE_SOCKET);
  });
});

/** A bridge bound to `sessionId` (labelled `label`) with a laptop call live from page P1. */
async function liveCallOn(sessionId: string, label: string): Promise<void> {
  server.bindSession(boundSessionFor(sessionId, label));
  const res = await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
  expect(res.body).toMatchObject({ type: "ack" });
  expect(state().call.phase).toBe("live");
}

/** The ack result of a call.place, or a failure naming what came back instead. */
function placeResult(res: { body: unknown }): unknown {
  expect(res.body).toMatchObject({ type: "ack" });
  return (res.body as { result?: unknown }).result;
}

// Regression: `/agentvox:vox` sent session.bind with no check on the call,
// and the handler accepted it, so running it in another session moved a live call there without
// asking. No surface may do that now.
describe("session.bind no longer silently moves a live call to another session (silent-move bug)", () => {
  it("refuses a bind to another session while a call is up, and leaves the call and its session alone", async () => {
    await liveCallOn("s-old", "old-proj");
    resolveBound = (id) => Promise.resolve(boundSessionFor(id));
    const res = await send(LINK_CLI, "session.bind", { sessionId: "s-new" });
    expect(res.body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect((res.body as { message: string }).message).toContain("old-proj");
    expect(state().session?.id).toBe("s-old");
    expect(state().call.phase).toBe("live");
    expect(sidebands[0]?.open).toBe(true);
    expect(events.filter((e) => e.kind === "session.bound" && e.ids?.surface === LINK_CLI.id)).toHaveLength(0);
  });

  it("refuses the band's bind too, and a bind while a placed call waits for its page", async () => {
    resolveBound = (id) => Promise.resolve(boundSessionFor(id, id));
    placeResult(await send(BAND, "call.place", { sessionId: "s-a" }));
    const res = await send(BAND, "session.bind", { sessionId: "s-b" });
    expect(res.body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect(state().session?.id).toBe("s-a");
  });

  it("still binds the session the call is already on (nothing moves)", async () => {
    await liveCallOn("s-old", "old-proj");
    resolveBound = (id) => Promise.resolve(boundSessionFor(id, "old-proj"));
    const res = await send(BAND, "session.bind", { sessionId: "s-old" });
    expect(res.body).toMatchObject({ type: "ack" });
    expect(state().call.phase).toBe("live");
  });
});

describe("POST /api/surface/commands: call.place (a person presses Call in a session)", () => {
  beforeEach(() => {
    resolveBound = (id) => Promise.resolve(boundSessionFor(id, `proj-${id}`));
  });

  it("refuses a terminal request that claims to be the companion page", async () => {
    const result = await fetch(`${baseUrl}${SURFACE_COMMANDS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        surface: P1,
        command: { type: "command", id: "terminal-start", name: "call.start", args: { sdpOffer: "v=0 offer" } },
      }),
    });
    expect(await result.json()).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect(sidebands).toHaveLength(0);
  });

  it("refuses pickup through the private terminal socket", async () => {
    const result = await postSocketJson(requireSocket(server.socketPath), SURFACE_COMMANDS_PATH, {
      surface: P1,
      command: { type: "command", id: "socket-start", name: "call.start", args: { sdpOffer: "v=0 offer" } },
    });
    expect(result.body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect(sidebands).toHaveLength(0);
  });

  it("rings again from the same session after expiry without replacing the bridge", async () => {
    placementWaitMs = 30;
    const ring = () => postSocketJson(requireSocket(server.socketPath), "/api/tools/ring", { sessionId: "s-a" });
    expect((await ring()).body).toMatchObject({ ok: true });
    const first = state().call.placement?.id;
    expect(state().session?.id).toBe("s-a");
    await until(() => state().call.placement?.status === "lapsed", "the ring to expire");
    expect(state().session).toBeNull();
    placementWaitMs = 120_000;
    expect((await ring()).body).toMatchObject({ ok: true });
    expect(state().call.placement?.status).toBe("waiting");
    expect(state().call.placement?.id).not.toBe(first);
    expect(state().session?.id).toBe("s-a");
    expect(sidebands).toHaveLength(0);
  });

  it("releases the binding obtained from the cold-start inbox when pickup expires", async () => {
    placementWaitMs = 30;
    server.prepareRingStartup(boundSessionFor("s-a"), false);
    expect(state().session).toBeNull();
    const ring = await postSocketJson(requireSocket(server.socketPath), "/api/tools/ring", { sessionId: "s-a" });
    expect(ring.status).toBe(200);
    expect(state().session?.id).toBe("s-a");
    await until(() => state().call.placement?.status === "lapsed", "cold-start ring to expire");
    expect(state().session).toBeNull();
  });

  it.each([false, true])("expires a temporary ring binding after /clear (retirement first: %s)", async (retireFirst) => {
    placementWaitMs = 220;
    const socket = requireSocket(server.socketPath);
    expect((await postSocketJson(socket, "/api/tools/ring", { sessionId: "s-a" })).status).toBe(200);
    const original = state().call.placement;
    const bindingGeneration = state().session?.bindingGeneration;
    if (retireFirst) {
      expect((await postSocketJson(socket, "/api/session-retirement", { sessionId: "s-a", socketPath: FAKE_SOCKET, sequence: 1 })).status).toBe(200);
    }
    expect((await postSocketJson(socket, "/api/session-report", {
      sessionId: "s-b", socketPath: FAKE_SOCKET, cwd: "/work/replacement", token: FAKE_TOKEN, sequence: 2,
    })).status).toBe(200);
    expect(state().session?.id).toBe("s-b");
    expect(state().call.placement).toMatchObject({ status: "waiting", expiresAt: original?.expiresAt });
    expect((await send(P1, "call.start", { sdpOffer: "v=0 stale", bindingGeneration })).body).toMatchObject({ type: "rejected" });
    await until(() => state().call.placement?.status === "lapsed", "the original ring deadline");
    expect(state().session).toBeNull();
    expect(createCount).toBe(0);
  });

  it("looks up and validates the band-less inbox again after its temporary binding expires", async () => {
    await server.close();
    const socketDir = mkdtempSync(join(tmpdir(), "vox-ring-inbox-"));
    const socket = join(socketDir, "9999.sock");
    writeFileSync(socket, "");
    const listing = vi.fn(() => JSON.stringify([{ kind: "interactive", pid: 9999, sessionId: "s-a", cwd: "/work", name: "test" }]));
    const run: RunCommand = (file, args) => Promise.resolve(file === "claude" && args.join(" ") === "agents --json" ? listing() : "");
    const check = vi.fn(() => Promise.resolve(9999));
    await startBridge(0, { socketDir, run, check });
    placementWaitMs = 30;
    const ring = () => postSocketJson(requireSocket(server.socketPath), "/api/tools/ring", { sessionId: "s-a" });
    expect((await ring()).status).toBe(200);
    await until(() => state().call.placement?.status === "lapsed", "the ring to expire");
    expect(state().session).toBeNull();
    expect(events.filter((event) => event.kind === "session.unbound")).toHaveLength(1);
    placementWaitMs = 60_000;
    expect((await ring()).status).toBe(200);
    expect(listing).toHaveBeenCalledTimes(2);
    expect(check.mock.calls).toEqual([[socket], [socket]]);
    expect(state().session?.id).toBe("s-a");
    expect(createCount).toBe(0);
  });

  it.each(["same", "other", "shell"])("preserves the existing %s binding when an unanswered ring expires", async (binding) => {
    if (binding === "shell") expect(await server.startShellSession("idle-shell")).toBe(true);
    else server.bindSession(boundSessionFor(binding === "same" ? "s-a" : "s-b"));
    const before = state().session;
    placementWaitMs = 30;
    const ring = await postSocketJson(requireSocket(server.socketPath), "/api/tools/ring", { sessionId: "s-a" });
    expect(ring.status).toBe(200);
    expect(state().session).toEqual(before);
    await until(() => state().call.placement?.status === "lapsed", "the ring to expire");
    expect(state().session).toEqual(before);
    expect(createCount).toBe(0);
  });

  it("binds the ringing session only when the page picks up over an idle shell", async () => {
    expect(await server.startShellSession("idle-shell")).toBe(true);
    expect((await postSocketJson(requireSocket(server.socketPath), "/api/tools/ring", { sessionId: "s-a" })).status).toBe(200);
    expect(state().session?.id).toBe("idle-shell");
    const placement = state().call.placement?.id;
    expect((await send(P1, "call.start", { sdpOffer: "v=0 offer" })).body).toMatchObject({ type: "ack" });
    expect(state().session?.id).toBe("s-a");
    expect(placeResult(await send(BAND, "call.place", { sessionId: "s-b" }))).toMatchObject({ outcome: "busy", call: placement });
  });

  it("keeps ready from moving a deferred ring and checks the displayed binding at pickup", async () => {
    server.bindSession(boundSessionFor("s-a", "previous"));
    const before = state().session;
    const socket = requireSocket(server.socketPath);
    expect((await postSocketJson(socket, "/api/tools/ring", { sessionId: "s-b" })).status).toBe(200);
    expect((await postSocketJson(socket, "/api/tools/ready", { sessionId: "s-a" })).body)
      .toMatchObject({ outcome: "busy", session: { label: "proj-s-b" } });
    expect(state().session).toEqual(before);
    const wrongBinding = await send(P1, "call.start", { sdpOffer: "v=0 offer", bindingGeneration: null });
    expect(wrongBinding.body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect(createCount).toBe(0);
    expect((await send(P1, "call.start", { sdpOffer: "v=0 offer" })).body).toMatchObject({ type: "ack" });
    expect(state().session?.id).toBe("s-b");
  });

  it("keeps repeated ring requests on the original deadline and lapses the ring when the binding changes", async () => {
    const ring = (sessionId: string) => postSocketJson(requireSocket(server.socketPath), "/api/tools/ring", { sessionId });
    expect((await ring("s-a")).status).toBe(200);
    const waiting = state().call.placement;
    expect((await ring("s-a")).status).toBe(200);
    expect(state().call.placement).toEqual(waiting);
    expect((await ring("s-b")).status).toBe(409);
    server.bindSession(boundSessionFor("s-b", "second"));
    expect(state().call.placement).toMatchObject({ id: waiting?.id, status: "lapsed", sessionId: "s-a" });
    expect(state().session?.id).toBe("s-b");
  });

  it("with no call anywhere, binds that session and waits for a page to start the call", async () => {
    const result = placeResult(await send(BAND, "call.place", { sessionId: "s-a" }));
    expect(result).toEqual({ outcome: "placing", call: expect.any(String) as string });
    const { call } = result as { call: string };
    expect(state().session?.id).toBe("s-a");
    expect(state().call).toEqual({ phase: "idle", media: null, placement: { id: call, status: "waiting", startOnArrival: true, expiresAt: expect.any(Number) as number }, tokenGeneration: 0 });
    expect(events.filter((e) => e.kind === "call.placed")).toHaveLength(1);
  });

  it("does not accept a direct Call command from TCP", async () => {
    const result = await postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, {
      surface: BAND, command: { type: "command", id: "tcp-place", name: "call.place", args: { sessionId: "s-a" } },
    });
    expect(result.body).toMatchObject({ type: "rejected", reason: "not-allowed" });
    expect(state().call.placement).toBeNull();
  });

  it("acks at a revision whose state already shows the placement", async () => {
    const res = await send(BAND, "call.place", { sessionId: "s-a" });
    expect((res.body as { rev: number }).rev).toBe(server.stateStore.rev);
    expect(state().call.placement?.status).toBe("waiting");
  });

  it("keeps a new placement when the old page's navigation repeats its hang-up", async () => {
    await liveCallOn("s-a", "old-session");
    expect((await send(P1, "call.hangUp")).body).toMatchObject({ type: "ack" });
    const placement = placeResult(await send(BAND, "call.place", { sessionId: "s-b" })) as { call: string };
    expect((await send(P1, "call.hangUp")).body).toMatchObject({ type: "ack" });
    expect(state().call.placement).toMatchObject({ id: placement.call, status: "waiting", startOnArrival: true });
    expect((await send(P2, "call.start", { sdpOffer: "v=0 offer" })).body).toMatchObject({ type: "ack" });
  });

  it("ends the placement when a page starts the call, keeping its call id", async () => {
    const { call } = placeResult(await send(BAND, "call.place", { sessionId: "s-a" })) as { call: string };
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    expect(state().call).toEqual({ phase: "live", media: "laptop", placement: null, tokenGeneration: 1 });
    // Pressed again from another session, the busy answer names the same call.
    const busy = placeResult(await send(BAND, "call.place", { sessionId: "s-b" }));
    expect(busy).toEqual({ outcome: "busy", call, starting: false, media: "laptop", session: { label: "proj-s-a" } });
  });

  it("refuses pickup for a different ring before any provider call", async () => {
    placeResult(await send(BAND, "call.place", { sessionId: "s-a" }));
    const attempt = await send(P1, "call.start", { sdpOffer: "v=0 offer", ring: "previous-ring" });
    expect(attempt.body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect(state().call.phase).toBe("idle");
    expect(sidebands).toHaveLength(0);
  });

  it("checks the expiry deadline even before the ring timer runs", async () => {
    const { call } = placeResult(await send(BAND, "call.place", { sessionId: "s-a" })) as { call: string };
    const deadline = state().call.placement?.expiresAt;
    if (deadline === undefined) throw new Error("ring has no pickup deadline");
    const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
    try {
      const attempt = await send(P1, "call.start", { sdpOffer: "v=0 offer", ring: call });
      expect(attempt.body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
      expect(state().call.phase).toBe("idle");
      expect(sidebands).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("answers here, changing nothing, when the call is already on that session", async () => {
    await liveCallOn("s-a", "proj-s-a");
    const before = server.stateStore.rev;
    expect(placeResult(await send(BAND, "call.place", { sessionId: "s-a" }))).toEqual({ outcome: "here" });
    expect(server.stateStore.rev).toBe(before);
    expect(sidebands[0]?.open).toBe(true);
  });

  it("answers here while a call placed from that session still waits for its page", async () => {
    placeResult(await send(BAND, "call.place", { sessionId: "s-a" }));
    expect(placeResult(await send(BAND, "call.place", { sessionId: "s-a" }))).toEqual({ outcome: "here" });
  });

  it("answers busy, naming the other session, and leaves its live call up", async () => {
    await liveCallOn("s-a", "proj-s-a");
    const before = server.stateStore.rev;
    const busy = placeResult(await send(BAND, "call.place", { sessionId: "s-b" }));
    expect(busy).toEqual({
      outcome: "busy",
      call: expect.any(String) as string,
      starting: false,
      media: "laptop",
      session: { label: "proj-s-a" },
    });
    expect(server.stateStore.rev).toBe(before);
    expect(state().session?.id).toBe("s-a");
    expect(sidebands[0]?.open).toBe(true);
  });

  it("says a call is starting, not up, when the other session's call still waits for its page", async () => {
    placeResult(await send(BAND, "call.place", { sessionId: "s-a" }));
    const busy = placeResult(await send(BAND, "call.place", { sessionId: "s-b" }));
    // No page holds it yet, so no device does either.
    expect(busy).toMatchObject({ outcome: "busy", starting: true, media: null, session: { label: "proj-s-a" } });
  });

  it("with the person's yes, hangs the other call up as Hang up does and places this one", async () => {
    await liveCallOn("s-a", "proj-s-a");
    const { call } = placeResult(await send(BAND, "call.place", { sessionId: "s-b" })) as { call: string };
    const result = placeResult(await send(BAND, "call.place", { sessionId: "s-b", replacing: call }));
    expect(result).toMatchObject({ outcome: "placing" });
    expect((result as { call: string }).call).not.toBe(call);
    expect(sidebands[0]?.open).toBe(false);
    expect(events.filter((e) => e.kind === "call.ended").map((e) => e.data)).toEqual([{ by: "terminal" }]);
    expect(state().session?.id).toBe("s-b");
    expect(state().call.placement?.status).toBe("waiting");
  });

  it("asks again, ending nothing, when the call the yes named is no longer the one up", async () => {
    await liveCallOn("s-a", "proj-s-a");
    const { call: first } = placeResult(await send(BAND, "call.place", { sessionId: "s-b" })) as { call: string };
    // Meanwhile that call ends and another session places its own.
    await send(BAND, "call.hangUp");
    placeResult(await send(BAND, "call.place", { sessionId: "s-c" }));
    const again = placeResult(await send(BAND, "call.place", { sessionId: "s-b", replacing: first }));
    expect(again).toMatchObject({ outcome: "busy", starting: true, session: { label: "proj-s-c" } });
    expect((again as { call: string }).call).not.toBe(first);
    expect(state().session?.id).toBe("s-c");
    expect(state().call.placement?.status).toBe("waiting");
  });

  it("regression: confirmation cannot hang up a replacement call that starts during session lookup", async () => {
    expect(placeResult(await send(BAND, "call.place", { sessionId: "s-a" }))).toMatchObject({ outcome: "placing" });
    expect((await send(P1, "call.start", { sdpOffer: "v=0 first-offer" })).body).toMatchObject({ type: "ack" });
    const target = { sessionId: "s-b" };
    const { call: first } = placeResult(await send(BAND, "call.place", target)) as { call: string };

    let releaseLookup: () => void = () => undefined;
    const lookupGate = new Promise<void>((resolve) => { releaseLookup = resolve; });
    const lookup = vi.fn(async (id: string) => {
      await lookupGate;
      return boundSessionFor(id, `proj-${id}`);
    });
    resolveBound = lookup;
    const confirmation = send(BAND, "call.place", { ...target, replacing: first });
    try {
      await until(() => lookup.mock.calls.length > 0, "the confirmed switch to reach session lookup");
      expect((await send(P2, "call.start", { sdpOffer: "v=0 replacement-offer" })).body).toMatchObject({ type: "ack" });
      expect(state().call.phase).toBe("live");
      expect(sidebands[0]?.open).toBe(false);
    } finally {
      releaseLookup();
    }

    const result = placeResult(await confirmation);
    expect(result).toEqual({
      outcome: "busy",
      call: expect.any(String) as string,
      starting: false,
      media: "laptop",
      session: { label: "proj-s-a" },
    });
    expect((result as { call: string }).call).not.toBe(first);
    expect(sidebands[1]?.open).toBe(true);
    expect(placeResult(await send(BAND, "call.place", target))).toEqual(result);
  });

  it("leaves a newer call on its original session when it starts during a confirmed hang-up", async () => {
    await liveCallOn("s-a", "proj-s-a");
    resolveBound = (id) => Promise.resolve(boundSessionFor(id, "proj-s-b"));
    const target = { sessionId: "s-b" };
    const { call: first } = placeResult(await send(BAND, "call.place", target)) as { call: string };
    const original = sidebands[0];
    if (original === undefined) throw new Error("the original call must have a sideband");
    original.holdClose = true;
    const confirmation = send(BAND, "call.place", { ...target, replacing: first });
    let starting: ReturnType<typeof send> | undefined;
    try {
      await until(() => original.sent.some((event) => event.type === "session.close"), "hang-up to reach the sideband");
      starting = send(P2, "call.start", { sdpOffer: "v=0 replacement-offer" });
      await until(() => state().call.phase === "connecting", "the replacement to start");
    } finally {
      original.close();
    }

    const [confirmed, started] = await Promise.all([confirmation, starting]);
    const result = placeResult(confirmed);
    expect(result).toMatchObject({ outcome: "busy", session: { label: "proj-s-a" } });
    expect((result as { call: string }).call).not.toBe(first);
    expect(started.body).toMatchObject({ type: "ack" });
    expect(server.boundSession?.sessionId).toBe("s-a");
    expect(state().call.placement).toBeNull();
    expect(sidebands[1]?.open).toBe(true);
  });

  it("places at once when the call the yes named has already ended and nothing replaced it", async () => {
    await liveCallOn("s-a", "proj-s-a");
    const { call } = placeResult(await send(BAND, "call.place", { sessionId: "s-b" })) as { call: string };
    await send(BAND, "call.hangUp");
    expect(placeResult(await send(BAND, "call.place", { sessionId: "s-b", replacing: call }))).toMatchObject({ outcome: "placing" });
  });

  it("lets only one of two sessions pressing Call at once win; the other is asked", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    resolveBound = async (id) => {
      await gate;
      return boundSessionFor(id, `proj-${id}`);
    };
    const fromA = send({ ...BAND, id: "band-a" }, "call.place", { sessionId: "s-a" });
    const fromB = send({ ...BAND, id: "band-b" }, "call.place", { sessionId: "s-b" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const outcomes = [placeResult(await fromA), placeResult(await fromB)] as { outcome: string; starting?: boolean }[];
    expect(outcomes.map((o) => o.outcome).sort()).toEqual(["busy", "placing"]);
    expect(outcomes.find((o) => o.outcome === "busy")?.starting).toBe(true);
    expect(events.filter((e) => e.kind === "session.bound")).toHaveLength(1);
  });

  it("does not move a live call when a bind and a placement race", async () => {
    await liveCallOn("s-a", "proj-s-a");
    const bind = send(LINK_CLI, "session.bind", { sessionId: "s-b" });
    const place = send(BAND, "call.place", { sessionId: "s-c" });
    const [bound, placed] = await Promise.all([bind, place]);
    expect(bound.body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect(placeResult(placed)).toMatchObject({ outcome: "busy" });
    expect(state().session?.id).toBe("s-a");
    expect(sidebands[0]?.open).toBe(true);
  });

  it("marks the placement lapsed when no page starts the call in time, and says so in an event", async () => {
    placementWaitMs = 30;
    const { call } = placeResult(await send(BAND, "call.place", { sessionId: "s-a" })) as { call: string };
    await until(() => state().call.placement?.status === "lapsed", "the placement to lapse");
    expect(state().call).toEqual({ phase: "idle", media: null, placement: { id: call, status: "lapsed", sessionId: "s-a" }, tokenGeneration: 0 });
    expect(state().session).toBeNull();
    expect(events.filter((e) => e.kind === "call.placement-lapsed")).toHaveLength(1);
    // A lapsed placement is not a call: another session places at once.
    expect(placeResult(await send(BAND, "call.place", { sessionId: "s-b" }))).toMatchObject({ outcome: "placing" });
  });

  it("refuses a stale pickup and accepts a fresh Start after expiry", async () => {
    placementWaitMs = 30;
    await postSocketJson(requireSocket(server.socketPath), "/api/tools/ring", { sessionId: "s-a" });
    const ring = state().call.placement?.id;
    await until(() => state().call.placement?.status === "lapsed", "the placement to lapse");
    const start = await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n", ring });
    expect(start.body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect(state().call.phase).toBe("idle");
    expect(sidebands).toHaveLength(0);
    expect((await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" })).body).toMatchObject({ type: "ack" });
  });

  // Drives the placement timer by hand, so the result can't depend on scheduling: Hang up must
  // clear it, and a callback that runs anyway must not lapse a hung-up placement.
  it("cancels a waiting placement on Hang up, without calling it lapsed", async () => {
    const WINDOW_MS = 123_456; // distinctive, so only the placement timer is picked out
    placementWaitMs = WINDOW_MS;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let lapse: (() => void) | undefined;
    let placementTimer: unknown;
    const cleared: unknown[] = [];
    const setSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      const handle = (realSetTimeout as (...a: unknown[]) => ReturnType<typeof setTimeout>)(fn, ms, ...rest);
      if (ms === WINDOW_MS) {
        lapse = fn;
        placementTimer = handle;
      }
      return handle;
    }));
    const clearSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: Parameters<typeof clearTimeout>[0]) => {
      cleared.push(handle);
      realClearTimeout(handle);
    }));
    try {
      placeResult(await send(BAND, "call.place", { sessionId: "s-a" }));
      expect(lapse).toBeDefined();
      await send(BAND, "call.hangUp");
      expect(state().call.placement).toBeNull();
      expect(cleared).toContain(placementTimer);
      // Even if the window's callback still ran, a hung-up placement must not turn lapsed.
      lapse?.();
      expect(state().call.placement).toBeNull();
      expect(events.filter((e) => e.kind === "call.placement-lapsed")).toHaveLength(0);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it("refuses as unavailable, naming the missing .env setting and never its value, when the bridge cannot call", async () => {
    await server.close();
    server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: null },
      publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
      home: privateHome(),
      socketValidationSupported: () => Promise.resolve(true),
    resolveBoundSession: (id) => Promise.resolve(boundSessionFor(id)),
    });
    baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
    expect(state().features.voice).toEqual({ missing: ["OPENAI_PROJECT_ID"] });
    const res = await send(BAND, "call.place", { sessionId: "s-a" });
    expect(res.body).toMatchObject({ type: "rejected", reason: "unavailable" });
    const { message } = res.body as { message: string };
    expect(message).toContain("OPENAI_PROJECT_ID");
    // Actionable: the bridge reads .env again on the next Call, so that is all the person needs.
    expect(message).toMatch(/Add it, then press Call again\.$/);
    expect(message).not.toContain("restart");
    expect(message).not.toContain("test-key-not-real");
    expect(state().session).toBeNull();
  });

  it("reports a bridge that has everything a call needs as missing nothing", () => {
    expect(state().features.voice).toEqual({ missing: [] });
  });

  it("refuses a session that is gone as not-allowed-now, ending nothing", async () => {
    await liveCallOn("s-a", "proj-s-a");
    const { call } = placeResult(await send(BAND, "call.place", { sessionId: "s-gone" })) as { call: string };
    resolveBound = (id) => Promise.reject(new SessionResolutionError(`No session ${id}.`));
    const res = await send(BAND, "call.place", { sessionId: "s-gone", replacing: call });
    expect(res.body).toMatchObject({ type: "rejected", reason: "not-allowed-now", message: "No session s-gone." });
    expect(sidebands[0]?.open).toBe(true);
    expect(state().session?.id).toBe("s-a");
  });

  // The hang-up question is answered by a press only, never by voice. The page carries the
  // voice model's events (tools, trigger phrases) and the phone carries a remote call; neither can
  // send the yes, so a live call stays up whatever either sends.
  it("refuses a yes (replacing) from the page, the phone or a launcher, and the call stays up", async () => {
    await liveCallOn("s-a", "proj-s-a");
    const { call } = placeResult(await send(BAND, "call.place", { sessionId: "s-b" })) as { call: string };
    for (const surface of [P1, PHONE, LINK_CLI]) {
      const res = await send(surface, "call.place", { sessionId: "s-b", replacing: call });
      expect(res.body).toMatchObject({ type: "rejected", reason: "not-allowed" });
    }
    expect(sidebands[0]?.open).toBe(true);
    expect(state().session?.id).toBe("s-a");
  });

  it("may be sent by the band only: a page, the phone and a launcher are refused", async () => {
    for (const surface of [P1, PHONE, LINK_CLI]) {
      const res = await send(surface, "call.place", { sessionId: "s-a" });
      expect(res.body).toMatchObject({ type: "rejected", reason: "not-allowed" });
    }
    expect(state().session).toBeNull();
  });
});

// Regression: a bridge started without its OpenAI settings told the person to restart Agent Vox,
// which nothing on the band or the page can do. Call reads .env again when a setting is missing.
describe("call.place with a voice setting missing reads .env again (restart dead end)", () => {
  /** The project's `.env`, which the test edits while the bridge runs. */
  let envFile: string;

  beforeEach(async () => {
    await server.close();
    const cwd = mkdtempSync(join(tmpdir(), "agentvox-env-project-"));
    envFile = join(cwd, ".env");
    writeFileSync(envFile, "OPENAI_PROJECT_ID=proj-test-not-real\n");
    const deps: LiveSessionDeps = {
      createSession: () => {
        createCount += 1;
        return Promise.resolve({ session: { id: `live_${String(createCount)}` }, transport: { type: "webrtc", sdp: "v=0 answer" } });
      },
      connect: () => {
        const sideband = new FakeSideband(false);
        sidebands.push(sideband);
        return sideband;
      },
    };
    server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: null, openaiProjectId: null },
      publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
      home: privateHome(),
      liveSessionDeps: deps,
      emit: (event) => {
        events.push(event);
      },
      socketValidationSupported: () => Promise.resolve(true),
    resolveBoundSession: (id) => Promise.resolve(boundSessionFor(id)),
      rereadVoiceSettings: () => rereadVoiceSettings({}, envFile),
    });
    baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
  });

  it("refuses while the key is missing, then places the call once it is in .env, without a restart", async () => {
    expect(state().features.voice).toEqual({ missing: ["OPENAI_API_KEY", "OPENAI_PROJECT_ID"] });

    // Pressed with only the project in .env: the re-read finds it, and the key is still missing.
    const refused = await send(BAND, "call.place", { sessionId: "s-a" });
    expect(refused.body).toMatchObject({
      type: "rejected",
      reason: "unavailable",
      message: "Can't call: OPENAI_API_KEY isn't set in ~/.agentvox/.env or your shell. Add it, then press Call again.",
    });
    expect(state().features.voice).toEqual({ missing: ["OPENAI_API_KEY"] });
    expect(state().session).toBeNull();

    // The person adds the key and presses Call again.
    writeFileSync(envFile, "OPENAI_PROJECT_ID=proj-test-not-real\nOPENAI_API_KEY=sk-test-not-real-0123456789abcdef\n");
    const placed = placeResult(await send(BAND, "call.place", { sessionId: "s-a" }));
    expect(placed).toEqual({ outcome: "placing", call: expect.any(String) as string });
    expect(state().features.voice).toEqual({ missing: [] });
    expect(state().session?.id).toBe("s-a");

    // The page starts the placed call with the settings just read.
    const started = await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    expect(started.body).toMatchObject({ type: "ack", result: { sdpAnswer: "v=0 answer" } });
    expect(createCount).toBe(1);

    // Each re-read is recorded by the names still missing, never a value.
    expect(events.filter((e) => e.kind === "voice.settings-reread").map((e) => e.data)).toEqual([
      { reason: "missing", missing: ["OPENAI_API_KEY"] },
      { reason: "missing", missing: [] },
    ]);
    const logged = JSON.stringify(events);
    expect(logged).not.toContain("sk-test-not-real");
    expect(logged).not.toContain("proj-test-not-real");
    expect(JSON.stringify(state())).not.toContain("sk-test-not-real");
  });

  it("a page's call.start with the key missing reads .env again too, and says to press Call again", async () => {
    const refused = await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    expect(refused.body).toMatchObject({
      type: "rejected",
      reason: "unavailable",
      message: "Can't call: OPENAI_API_KEY isn't set in ~/.agentvox/.env or your shell. Add it, then press Call again.",
    });
    writeFileSync(envFile, "OPENAI_PROJECT_ID=proj-test-not-real\nOPENAI_API_KEY=sk-test-not-real-0123456789abcdef\n");
    const started = await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    expect(started.body).toMatchObject({ type: "ack", result: { sdpAnswer: "v=0 answer" } });
  });

  it("does not read .env again while every setting is present", async () => {
    writeFileSync(envFile, "OPENAI_PROJECT_ID=proj-test-not-real\nOPENAI_API_KEY=sk-test-not-real-0123456789abcdef\n");
    placeResult(await send(BAND, "call.place", { sessionId: "s-a" }));
    // The settings are present now; a later edit to .env is not read by the next call.
    writeFileSync(envFile, "");
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    expect(createCount).toBe(1);
    expect(events.filter((e) => e.kind === "voice.settings-reread")).toHaveLength(1);
  });
});

// Regression: a key that was present but wrong (OpenAI answers 401) still needed a restart of
// Agent Vox to take a corrected .env, which nothing lets a person do. After a 401 or 403, the
// next Call with no call up reads .env again; otherwise .env is not read on a press.
describe("a start OpenAI refused over the key or project reads .env again on the next Call (wrong key)", () => {
  const WRONG_KEY = "sk-test-wrong-not-real-0000";
  const RIGHT_KEY = "sk-test-right-not-real-1111";
  const WRONG_PROJECT = "proj-test-wrong-not-real";
  const RIGHT_PROJECT = "proj-test-right-not-real";
  /** The project's `.env`, which the test edits while the bridge runs. */
  let envFile: string;
  /** The key and project of every session OpenAI was asked to create, in order. */
  let createdWith: { apiKey: string; projectId: string | null }[];
  /** When true, OpenAI answers the next start 503 (unavailable), whatever the settings. */
  let limitNext: boolean;

  /** OpenAI's own error for a refused start, as its client throws it; its text holds no key. */
  function refusal(status: 401 | 403 | 503): APIError {
    return APIError.generate(status, { error: { message: `refused (${String(status)})` } }, undefined, new Headers());
  }

  /** A bridge started as the CLI starts it: settings from `.env`, read again through the real reader. */
  async function startBridge(contents: string): Promise<void> {
    await server.close();
    const cwd = mkdtempSync(join(tmpdir(), "agentvox-env-project-"));
    envFile = join(cwd, ".env");
    writeFileSync(envFile, contents);
    createdWith = [];
    limitNext = false;
    // A stand-in for OpenAI that accepts only the right key and project.
    const deps: LiveSessionDeps = {
      createSession: (_params, credentials) => {
        createdWith.push({ apiKey: credentials.apiKey, projectId: credentials.projectId });
        if (limitNext) {
          limitNext = false;
          return Promise.reject(refusal(503));
        }
        if (credentials.apiKey !== RIGHT_KEY) return Promise.reject(refusal(401));
        if (credentials.projectId !== RIGHT_PROJECT) return Promise.reject(refusal(403));
        createCount += 1;
        return Promise.resolve({ session: { id: `live_${String(createCount)}` }, transport: { type: "webrtc", sdp: "v=0 answer" } });
      },
      connect: () => {
        const sideband = new FakeSideband(false);
        sidebands.push(sideband);
        return sideband;
      },
    };
    server = new AgentVoxServer({
      config: {
        ...DEFAULT_CONFIG,
        port: 0,
        openBrowser: false,
        ...rereadVoiceSettings({}, envFile),
      },
      publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
      home: privateHome(),
      liveSessionDeps: deps,
      emit: (event) => {
        events.push(event);
      },
      socketValidationSupported: () => Promise.resolve(true),
    resolveBoundSession: (id) => Promise.resolve(boundSessionFor(id, `proj-${id}`)),
      rereadVoiceSettings: () => rereadVoiceSettings({}, envFile),
    });
    baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
  }

  function rereads(): unknown[] {
    return events.filter((e) => e.kind === "voice.settings-reread").map((e) => e.data);
  }

  /** Presses Call in `sessionId` and has the page start the placed call; the start's answer. */
  async function callFrom(sessionId: string): Promise<unknown> {
    placeResult(await send(BAND, "call.place", { sessionId }));
    return (await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" })).body;
  }

  it("a wrong key is refused 401; once corrected in .env, the next Call places with the new key, no restart", async () => {
    await startBridge(`OPENAI_API_KEY=${WRONG_KEY}\nOPENAI_PROJECT_ID=${RIGHT_PROJECT}\n`);
    expect(state().features.voice).toEqual({ missing: [] });
    // The advice is true: pressing Call again is all a corrected key needs.
    expect(await callFrom("s-a")).toMatchObject({
      type: "rejected",
      message: "The OpenAI key was refused (401): check OPENAI_API_KEY in .env, then press Call again.",
    });
    expect(createdWith.map((c) => c.apiKey)).toEqual([WRONG_KEY]);
    expect(rereads()).toEqual([]);

    writeFileSync(envFile, `OPENAI_API_KEY=${RIGHT_KEY}\nOPENAI_PROJECT_ID=${RIGHT_PROJECT}\n`);
    expect(await callFrom("s-a")).toMatchObject({ type: "ack", result: { sdpAnswer: "v=0 answer" } });
    expect(createdWith.map((c) => c.apiKey)).toEqual([WRONG_KEY, RIGHT_KEY]);
    expect(state().call.phase).toBe("live");
    expect(rereads()).toEqual([{ reason: "refused", missing: [] }]);

    // Names only: neither key, nor the project, reaches an event or the state.
    const logged = JSON.stringify(events) + JSON.stringify(state());
    for (const secret of [WRONG_KEY, RIGHT_KEY, RIGHT_PROJECT]) expect(logged).not.toContain(secret);
  });

  it("a wrong project is refused 403; once corrected in .env, the next Call places with it", async () => {
    await startBridge(`OPENAI_API_KEY=${RIGHT_KEY}\nOPENAI_PROJECT_ID=${WRONG_PROJECT}\n`);
    expect(await callFrom("s-a")).toMatchObject({
      type: "rejected",
      message: "OpenAI refused voice access (403): check OPENAI_PROJECT_ID in .env, then press Call again.",
    });
    writeFileSync(envFile, `OPENAI_API_KEY=${RIGHT_KEY}\nOPENAI_PROJECT_ID=${RIGHT_PROJECT}\n`);
    expect(await callFrom("s-a")).toMatchObject({ type: "ack" });
    expect(createdWith.map((c) => c.projectId)).toEqual([WRONG_PROJECT, RIGHT_PROJECT]);
    expect(rereads()).toEqual([{ reason: "refused", missing: [] }]);
  });

  it("a third press reads nothing: the re-read clears once the settings were read again", async () => {
    await startBridge(`OPENAI_API_KEY=${WRONG_KEY}\nOPENAI_PROJECT_ID=${RIGHT_PROJECT}\n`);
    await callFrom("s-a");
    writeFileSync(envFile, `OPENAI_API_KEY=${RIGHT_KEY}\nOPENAI_PROJECT_ID=${RIGHT_PROJECT}\n`);
    await callFrom("s-a");
    expect((await send(P1, "call.hangUp")).body).toMatchObject({ type: "ack" });
    // An edit after a good start is not read by the next press.
    writeFileSync(envFile, `OPENAI_API_KEY=${WRONG_KEY}\nOPENAI_PROJECT_ID=${RIGHT_PROJECT}\n`);
    expect(await callFrom("s-a")).toMatchObject({ type: "ack" });
    expect(createdWith.map((c) => c.apiKey)).toEqual([WRONG_KEY, RIGHT_KEY, RIGHT_KEY]);
    expect(rereads()).toHaveLength(1);
  });

  it("nothing is read again under a call in progress: presses here and elsewhere, and a page reload, keep its settings", async () => {
    await startBridge(`OPENAI_API_KEY=${RIGHT_KEY}\nOPENAI_PROJECT_ID=${RIGHT_PROJECT}\n`);
    expect(await callFrom("s-a")).toMatchObject({ type: "ack" });
    writeFileSync(envFile, `OPENAI_API_KEY=${WRONG_KEY}\nOPENAI_PROJECT_ID=${WRONG_PROJECT}\n`);
    expect(placeResult(await send(BAND, "call.place", { sessionId: "s-a" }))).toEqual({ outcome: "here" });
    expect(placeResult(await send(BAND, "call.place", { sessionId: "s-b" }))).toMatchObject({ outcome: "busy" });
    // The page reloads mid-call: its new start replaces the call with the settings it had.
    expect((await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" })).body).toMatchObject({ type: "ack" });
    expect(createdWith).toEqual([
      { apiKey: RIGHT_KEY, projectId: RIGHT_PROJECT },
      { apiKey: RIGHT_KEY, projectId: RIGHT_PROJECT },
    ]);
    expect(rereads()).toEqual([]);
  });

  it("a refusal that is not about the settings (503) reads nothing again", async () => {
    await startBridge(`OPENAI_API_KEY=${RIGHT_KEY}\nOPENAI_PROJECT_ID=${RIGHT_PROJECT}\n`);
    limitNext = true;
    expect(await callFrom("s-a")).toMatchObject({ type: "rejected" });
    writeFileSync(envFile, `OPENAI_API_KEY=${WRONG_KEY}\nOPENAI_PROJECT_ID=${RIGHT_PROJECT}\n`);
    expect(await callFrom("s-a")).toMatchObject({ type: "ack" });
    expect(createdWith.map((c) => c.apiKey)).toEqual([RIGHT_KEY, RIGHT_KEY]);
    expect(rereads()).toEqual([]);
  });
});

// The device holding the call's microphone reports it lost so the user, who may not be looking at
// the screen, hears it once. Expected appends follow the decision: one commentary per loss, also
// on a muted call, and only from the call's own microphone holder.
describe("call.reportMicrophone", () => {
  /** The spoken notes about a lost microphone that reached the voice model. */
  function lossNotes(sideband: FakeSideband | undefined): unknown[] {
    return (sideband?.sent ?? []).filter(
      (e) => e.type === "session.commentary.append" && (e as { content?: unknown }).content === MICROPHONE_LOST_NOTE,
    );
  }

  it("speaks a lost microphone once, even while the call is muted", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    await send(P1, "call.setMuted", { muted: true });
    const res = await send(P1, "call.reportMicrophone", { lost: true });
    expect(res.body).toMatchObject({ type: "ack" });
    expect(state().muted).toBe(true);
    expect(lossNotes(sidebands[0])).toHaveLength(1);
    expect(lossNotes(sidebands[0])[0]).toMatchObject({ type: "session.commentary.append", delegation_id: null });
    await send(P1, "call.reportMicrophone", { lost: true });
    expect(lossNotes(sidebands[0])).toHaveLength(1);
  });

  // Regression: the page goes live on its own data channel, which can happen before
  // the bridge's sideband accepts appends; a loss reported then must still be spoken, once.
  it("speaks a loss reported before the sideband accepts appends, once the session starts", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    const sideband = sidebands[0];
    if (sideband === undefined) throw new Error("no sideband");
    sideband.isOpen = false;
    expect((await send(P1, "call.reportMicrophone", { lost: true })).body).toMatchObject({ type: "ack" });
    expect(lossNotes(sideband)).toHaveLength(0);
    sideband.isOpen = true;
    sideband.start();
    expect(lossNotes(sideband)).toHaveLength(1);
    sideband.start();
    expect(lossNotes(sideband)).toHaveLength(1);
  });

  it("speaks a second loss after the microphone came back", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    await send(P1, "call.reportMicrophone", { lost: true });
    expect((await send(P1, "call.reportMicrophone", { lost: false })).body).toMatchObject({ type: "ack" });
    expect(lossNotes(sidebands[0])).toHaveLength(1);
    await send(P1, "call.reportMicrophone", { lost: true });
    expect(lossNotes(sidebands[0])).toHaveLength(2);
  });

  it("refuses a report from a page that does not hold the call, and says nothing", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    const res = await send(P2, "call.reportMicrophone", { lost: true });
    expect(res.body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect(lossNotes(sidebands[0])).toHaveLength(0);
  });

  it("refuses the band, which holds no microphone", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    const res = await send(BAND, "call.reportMicrophone", { lost: true });
    expect(res.body).toMatchObject({ type: "rejected", reason: "not-allowed" });
    expect(lossNotes(sidebands[0])).toHaveLength(0);
  });

  it("refuses a phone surface while the call is on the laptop", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    const res = await send(PHONE, "call.reportMicrophone", { lost: true });
    expect(res.body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect(lossNotes(sidebands[0])).toHaveLength(0);
  });

  it("acks a report with no call up, changing nothing", async () => {
    const revBefore = server.stateStore.rev;
    const res = await send(P1, "call.reportMicrophone", { lost: true });
    expect(res.body).toEqual({ type: "ack", commandId: "c1", rev: revBefore });
    expect(sidebands).toHaveLength(0);
  });

  it("rejects arguments other than { lost: boolean }", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    const res = await send(P1, "call.reportMicrophone", { lost: "yes" });
    expect(res.body).toMatchObject({ type: "rejected", reason: "invalid-args" });
    expect(lossNotes(sidebands[0])).toHaveLength(0);
  });
});
