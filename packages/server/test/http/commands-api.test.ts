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
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BridgeState, SurfaceIdentity } from "@agtvox/contracts";
import { SessionResolutionError } from "../../src/claude/sessions.js";
import type { BoundSession } from "../../src/claude/bound-session.js";
import type { ConnectClientEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import type { LiveSessionDeps, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { AgentVoxServer } from "../../src/server.js";
import { fakeStore, type FakeStore } from "../mailbox/fake-store.js";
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
/** When true, new sidebands throw on a mute. */
let failMute: boolean;
let nextCommandId: number;
/** Every event the bridge emitted, in order. */
let events: EmitInput<EventKind>[];
/** What the injected session resolver does for an id; defaults to "no such session". */
let resolveBound: (sessionId: string) => Promise<BoundSession>;

/** A fake messaging token that must never appear in an event. */
const FAKE_TOKEN = "tok-test-not-real";
const FAKE_SOCKET = "/tmp/cc-socks/9999.sock";

function boundSessionFor(sessionId: string): BoundSession {
  return {
    sessionId,
    socketPath: FAKE_SOCKET,
    token: FAKE_TOKEN,
    label: "new-proj",
    cwd: "/x/new-proj",
    interrupt: { kind: "none" },
  };
}

beforeEach(async () => {
  sidebands = [];
  creationGate = null;
  createCount = 0;
  failMute = false;
  nextCommandId = 0;
  events = [];
  resolveBound = (sessionId) => Promise.reject(new SessionResolutionError(`No session ${sessionId}.`));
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
    emit: (event) => {
      events.push(event);
    },
    resolveBoundSession: (sessionId) => resolveBound(sessionId),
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

describe("POST /api/surface/commands: session.bind (a surface binds the bridge to a session)", () => {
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

  it("lets a launcher bind, as /vox:voice does", async () => {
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
