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
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BridgeState, SurfaceIdentity } from "@agtvox/contracts";
import type { ConnectClientEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import type { LiveSessionDeps, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { AgentVoxServer } from "../../src/server.js";
import { postJson } from "./helpers.js";

/** A sideband that records what the bridge sent and drops once the session asks to close. */
class FakeSideband implements SidebandLike {
  readonly #onClose: (() => void)[] = [];
  readonly sent: ConnectClientEvent[] = [];
  open = true;

  constructor(private readonly failMute: boolean) {}

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    // Only the close channel matters here; TypeScript cannot narrow K across the generic index.
    const l: unknown = listener;
    if (event === "close") this.#onClose.push(l as () => void);
  }

  send(event: ConnectClientEvent): void {
    if (this.failMute && event.type === "session.input_audio.mute") throw new Error("sideband is not open");
    this.sent.push(event);
    if (event.type === "session.close") this.close();
  }

  close(): void {
    this.open = false;
    for (const l of this.#onClose.splice(0)) l();
  }
}

const P1: SurfaceIdentity = { host: "page", role: "media", id: "p1" };
const P2: SurfaceIdentity = { host: "page", role: "media", id: "p2" };
const BAND: SurfaceIdentity = { host: "claude-code", role: "control", id: "s1" };

let server: AgentVoxServer;
let baseUrl: string;
let sidebands: FakeSideband[];
/** When set, OpenAI's session creation waits for it, holding the call in set-up. */
let creationGate: Promise<void> | null;
/** How many sessions OpenAI was asked to create. */
let createCount: number;
/** When true, new sidebands throw on a mute. */
let failMute: boolean;
let nextCommandId: number;

beforeEach(async () => {
  sidebands = [];
  creationGate = null;
  createCount = 0;
  failMute = false;
  nextCommandId = 0;
  const deps: LiveSessionDeps = {
    createSession: async () => {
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
    liveSessionDeps: deps,
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
  });
  baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
});

afterEach(async () => {
  await server.close();
});

/** Posts one command envelope from `surface`; `id` defaults to a fresh one. */
function send(
  surface: SurfaceIdentity,
  name: string,
  args: unknown = {},
  id = `c${String(++nextCommandId)}`,
): Promise<{ status: number; body: unknown }> {
  return postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, { surface, command: { type: "command", id, name, args } });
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
  it("starts a call: an ack carrying the SDP answer, and the bridge shows the call", async () => {
    const res = await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ type: "ack", commandId: "c1", rev: server.stateStore.rev, result: { sdpAnswer: "v=0 answer" } });
    const legacy = await fetch(`${baseUrl}/api/state`);
    expect(await legacy.json()).toMatchObject({ voiceConnected: true });
    expect(state().call).toEqual({ phase: "live", media: "laptop" });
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
    expect(state().call).toEqual({ phase: "idle", media: null });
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
});

describe("the bridge state the server publishes", () => {
  it("starts idle and unbound at rev 0", () => {
    expect(server.stateStore.rev).toBe(0);
    expect(state()).toEqual({
      call: { phase: "idle", media: null },
      muted: false,
      session: null,
      agent: { requests: [], lastEnded: null },
      permission: null,
      remoteLink: null,
      features: { remoteLinks: false },
    });
  });

  it("returns to idle when the call ends", async () => {
    await send(P1, "call.start", { sdpOffer: "v=0 offer\r\n" });
    await send(P1, "call.hangUp");
    expect(state().call).toEqual({ phase: "idle", media: null });
  });
});
