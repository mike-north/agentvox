/**
 * The WebSocket surface transport at `/api/surface`: `hello` first, then the full state after
 * `hello` and after every change, each command's answer to its sender only, the remote link hidden
 * from the `remote-media` role, heartbeats, and the close codes for a protocol mismatch, a missing
 * `hello`, an invalid frame and an oversized one, each closing only the connection at fault.
 *
 * Most cases run on the assembled bridge (a real `AgentVoxServer` with OpenAI's network replaced)
 * through Node's global `WebSocket`; the transport's own timing (heartbeat, hello timeout) runs on
 * a `SurfaceSocket` mounted alone.
 *
 * Expected values follow the architecture design's "Envelopes" and "Transports" sections and the
 * plan's Task 12 (review focus 5), written by hand.
 *
 * A call start whose connection drops before its SDP answer is written waits a reconnect window
 * for the same surface to replay it (`SETUP_RECONNECT_MS`, 5 s); tests of abandonment pin that
 * window to 0, the setting with no window, or shorten it.
 *
 * @see https://github.com/mike-north/agentvox/issues/256 (page lost while setup is opening)
 * @see https://www.rfc-editor.org/rfc/rfc6455#section-7.4 (close codes; 1009 "message too big")
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Envelopes", "Transports")
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 12)
 */
import { mkdtempSync } from "node:fs";
import { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SOCKET_CLOSE,
  bridgeFrameSchema,
  type BridgeFrame,
  type BridgeState,
  type SurfaceIdentity,
} from "@agtvox/contracts";
import type { ConnectClientEvent } from "openai/resources/live/sideband/sideband";
import { WebSocket as ServerWebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandAnswer } from "../../src/bridge/commands.js";
import { BridgeStateStore } from "../../src/bridge/state-store.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { Router } from "../../src/http/router.js";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import { SETUP_RECONNECT_MS } from "../../src/http/pending-call-answers.js";
import { SURFACE_SOCKET_PATH, SurfaceSocket } from "../../src/http/surface-socket.js";
import type { LiveSessionDeps, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { AgentVoxServer } from "../../src/server.js";
import { listen, postJson, TEST_REPLY_TOKEN, type RunningServer } from "./helpers.js";
import { privateHome } from "../support/private-home.js";

/** A sideband that records what the bridge sent and drops once the session asks to close. */
class FakeSideband implements SidebandLike {
  /** The fake transport accepts appends immediately unless a test holds it connecting. */
  isOpen = true;
  readonly #onClose: (() => void)[] = [];
  readonly #messages: ((event: unknown) => void)[] = [];
  readonly sent: ConnectClientEvent[] = [];
  open = true;

  /** Delays the close a `session.close` asks for until this settles, as the provider's answer would. */
  constructor(readonly closeDelay?: Promise<void>) {}

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    // Only the close and event channels matter here; TypeScript cannot narrow K across the generic index.
    const l: unknown = listener;
    if (event === "close") this.#onClose.push(l as () => void);
    if (event === "event") this.#messages.push(l as (event: unknown) => void);
  }

  /** Delivers a server event, as the SDK's event channel would. */
  receive(event: unknown): void {
    for (const listener of this.#messages) listener(event);
  }

  send(event: ConnectClientEvent): void {
    this.sent.push(event);
    if (event.type !== "session.close") return;
    if (this.closeDelay === undefined) this.close();
    else void this.closeDelay.then(() => { this.close(); });
  }

  close(): void {
    this.open = false;
    for (const l of this.#onClose.splice(0)) l();
  }
}

/** A test's end of one surface connection: the frames it received and how it closed. */
class TestClient {
  readonly frames: BridgeFrame[] = [];
  readonly raw: string[] = [];
  readonly closed: Promise<number>;
  readonly #ws: WebSocket;
  readonly #waiters = new Set<() => void>();

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      const text = String(event.data);
      this.raw.push(text);
      this.frames.push(bridgeFrameSchema.parse(JSON.parse(text)));
      for (const wake of this.#waiters) wake();
    });
    this.closed = new Promise((resolve) => {
      ws.addEventListener("close", (event) => {
        resolve(event.code);
        for (const wake of this.#waiters) wake();
      });
    });
  }

  static async open(url: string, browser = true): Promise<TestClient> {
    const ws = new WebSocket(url, browser ? { headers: { origin: new URL(url.replace(/^ws:/, "http:")).origin } } : undefined);
    const client = new TestClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => {
        resolve();
      });
      ws.addEventListener("error", () => {
        reject(new Error("websocket failed to open"));
      });
    });
    return client;
  }

  send(value: unknown): void {
    this.#ws.send(typeof value === "string" ? value : JSON.stringify(value));
  }

  hello(surface: SurfaceIdentity, protocol = 1): void {
    this.send({ type: "hello", protocol, surface });
  }

  command(id: string, name: string, args: unknown = {}, resume?: true): void {
    this.send({ type: "command", id, name, args, resume });
  }

  /** The first received frame of `type` (from index `from`) that `match` accepts, waiting for it. */
  async next<T extends BridgeFrame["type"]>(
    type: T,
    match: (frame: Extract<BridgeFrame, { type: T }>) => boolean = () => true,
    from = 0,
  ): Promise<Extract<BridgeFrame, { type: T }>> {
    const deadline = Date.now() + 2000;
    for (;;) {
      const found = this.frames
        .slice(from)
        .find((f): f is Extract<BridgeFrame, { type: T }> => f.type === type && match(f as Extract<BridgeFrame, { type: T }>));
      if (found !== undefined) return found;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for a ${type} frame; got ${JSON.stringify(this.frames)}`);
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          this.#waiters.delete(wake);
          resolve();
        };
        this.#waiters.add(wake);
        setTimeout(wake, remaining).unref();
      });
    }
  }

  close(): void {
    this.#ws.close();
  }
}

function gate(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const P1: SurfaceIdentity = { host: "page", role: "media", id: "p1" };
/**
 * Holds the server's first write of `commandId`'s ack without ever completing it, as a socket
 * that dropped mid-write would: the session is open and its answer unwritten.
 */
function holdAnswerWrite(commandId: string): { held: Promise<void>; restore: () => void } {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the mock forwards with the original socket as receiver
  const originalSend = ServerWebSocket.prototype.send;
  const holding = gate();
  let held = false;
  const spy = vi.spyOn(ServerWebSocket.prototype, "send").mockImplementation(function (this: ServerWebSocket, data, options, callback) {
    if (!held && typeof data === "string" && data.includes('"type":"ack"') && data.includes(`"commandId":"${commandId}"`)) {
      held = true;
      holding.release();
      return;
    }
    originalSend.call(this, data, options, callback);
  });
  return { held: holding.promise, restore: () => { spy.mockRestore(); } };
}

/** The setting with no reconnect window: a dropped connection abandons its unwritten answer at once. */
const NO_RECONNECT_WINDOW = { setupReconnectMs: 0 };
const P2: SurfaceIdentity = { host: "page", role: "media", id: "p2" };

describe("the surface socket on the assembled bridge", () => {
  it("refuses an origin-less WebSocket pickup even when it claims the page's role", async () => {
    const create = vi.fn(() => Promise.resolve());
    await startBridge(create);
    const client = await TestClient.open(wsUrl, false);
    try {
      client.hello(P1);
      await client.next("state");
      client.command("terminal-pickup", "call.start", { sdpOffer: "v=0 offer" });
      expect(await client.next("rejected")).toMatchObject({ commandId: "terminal-pickup", reason: "not-allowed-now" });
      expect(create).not.toHaveBeenCalled();
    } finally {
      client.close();
    }
  });
  let server: AgentVoxServer;
  let httpUrl: string;
  let wsUrl: string;
  let sidebands: FakeSideband[];
  /** Everything the bridge logged, so a test can see that it noticed a socket close. */
  let events: EmitInput<EventKind>[];
  const clients: TestClient[] = [];
  let onEvent: ((event: EmitInput<EventKind>) => void) | undefined;

  /** When set, sessions opened from now on close only once it settles. */
  let sidebandCloseDelay: Promise<void> | undefined;
  let requestedStandby: unknown;

  it.each([false, true])("only enables standby for a page that can display its cues (%s)", async (supportsCues) => {
    await startBridge(undefined, { standbyEnabled: true });
    const page = await TestClient.open(supportsCues ? `${wsUrl}?standby=1` : wsUrl);
    clients.push(page);
    page.hello(P1);
    const { state } = await page.next("state");
    // Both pages use the current call contract so the standby capability is the only difference.
    page.command("start", "call.start", {
      bindingGeneration: state.session?.bindingGeneration ?? null,
      sdpOffer: "v=0 offer",
    });
    const ack = await page.next("ack", (frame) => frame.commandId === "start");
    expect(ack.result).toEqual({ sdpAnswer: "v=0 answer" });
    expect(requestedStandby).toBe(supportsCues ? 60 : undefined);
  });

  it.each([false, true])("warns aloud only when the current page lacks a microphone cue (%s)", async (supportsCues) => {
    await startBridge(undefined, { standbyEnabled: true });
    const page = await TestClient.open(supportsCues ? `${wsUrl}?standby=1` : wsUrl);
    clients.push(page);
    page.hello(P1);
    const { state } = await page.next("state");
    page.command("start", "call.start", { bindingGeneration: state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" });
    await page.next("state", (frame) => frame.state.call.phase === "live");
    const sideband = sidebands[0];
    if (sideband === undefined) throw new Error("no sideband");
    sideband.receive({ type: "session.started", event_id: "ready", session: { id: "live_1" } });
    if (supportsCues) sideband.receive({ type: "session.paused", event_id: "pause" });
    for (const [i, lost] of [true, true, false, true].entries()) {
      const id = `mic-${String(i)}`;
      page.command(id, "call.reportMicrophone", { lost });
      await page.next("ack", (frame) => frame.commandId === id);
    }
    const commentary = sideband.sent.flatMap((event) => event.type === "session.commentary.append" ? [event.content] : []);
    expect(commentary).toHaveLength(supportsCues ? 0 : 2);
    for (const note of commentary) expect(note).toContain("I've lost your microphone.");
  });

  it("sends standby status only to a page that opts into it", async () => {
    await startBridge();
    const older = await connect(P1);
    const page = await TestClient.open(`${wsUrl}?standby=1`);
    clients.push(page);
    page.hello(P2);
    expect((await older.next("state")).state.call).not.toHaveProperty("standby");
    expect((await page.next("state")).state.call.standby).toEqual({
      enabled: false, paused: false, waitingNotes: 0, savings: null,
    });
  });

  async function startBridge(beforeCreate?: () => Promise<void>, opts: { setupReconnectMs?: number; standbyEnabled?: boolean } = {}): Promise<void> {
    const { standbyEnabled = false, ...serverOpts } = opts;
    sidebands = [];
    events = [];
    let created = 0;
    const deps: LiveSessionDeps = {
      createSession: async ({ session }) => {
        requestedStandby = session.idle_timeout_s;
        await beforeCreate?.();
        created += 1;
        return { session: { id: `live_${String(created)}` }, transport: { type: "webrtc", sdp: "v=0 answer" } };
      },
      connect: () => {
        const sideband = new FakeSideband(sidebandCloseDelay);
        sidebands.push(sideband);
        return sideband;
      },
    };
    server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project", standbyEnabled },
      publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
      home: privateHome(),
      liveSessionDeps: deps,
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
      mintReplyToken: () => TEST_REPLY_TOKEN,
      emit: (event) => {
        events.push(event);
        onEvent?.(event);
      },
      ...serverOpts,
    });
    const port = await server.listen();
    httpUrl = `http://127.0.0.1:${String(port)}`;
    wsUrl = `ws://127.0.0.1:${String(port)}${SURFACE_SOCKET_PATH}`;
  }

  async function connect(surface?: SurfaceIdentity): Promise<TestClient> {
    const client = await TestClient.open(wsUrl);
    clients.push(client);
    if (surface !== undefined) {
      client.hello(surface);
      await client.next("state");
    }
    return client;
  }

  afterEach(async () => {
    vi.useRealTimers();
    sidebandCloseDelay = undefined;
    onEvent = undefined;
    for (const client of clients.splice(0)) client.close();
    await server.close();
  });

  it("omits the drop extension for an older open page and sends it to an opted-in page", async () => {
    await startBridge();
    const old = await connect(P1);
    const current = await TestClient.open(`${wsUrl}?callDrop=1`);
    clients.push(current);
    current.hello(P2);
    await current.next("state");
    server.stateStore.set({ ...server.stateStore.state, call: { phase: "idle", media: null, placement: null, dropped: "expired" } });
    expect((await old.next("state", (frame) => frame.rev === server.stateStore.rev)).state.call).toEqual({ phase: "idle", media: null, placement: null });
    expect((await current.next("state", (frame) => frame.rev === server.stateStore.rev)).state.call.dropped).toBe("expired");
  });

  it("refuses a pre-upgrade Call offer without a binding generation and sends a reload message", async () => {
    const create = vi.fn();
    await startBridge(create);
    const old = await connect(P1);
    old.command("old-start", "call.start", { sdpOffer: "v=0 offer\r\n" });
    expect(await old.next("rejected", (frame) => frame.commandId === "old-start")).toEqual({
      type: "rejected", commandId: "old-start", reason: "invalid-args",
      message: "Reload the page before pressing Call again.",
    });
    expect(create).not.toHaveBeenCalled();
    expect(server.stateStore.state.call.phase).toBe("idle");
  });

  it("answers hello with the store's run, rev and an idle state", async () => {
    await startBridge();
    const client = await TestClient.open(wsUrl);
    clients.push(client);
    client.hello(P1);
    const state = await client.next("state");
    expect(state.run).toBe(server.stateStore.run);
    expect(state.rev).toBe(server.stateStore.rev);
    expect(state.state.call.phase).toBe("idle");
  });

  it("sends the change to every surface and the ack, with its SDP answer, only to the sender", async () => {
    await startBridge();
    const p1 = await connect(P1);
    const p2 = await connect(P2);
    p1.command("c1", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer\r\n" });
    const ack = await p1.next("ack", (a) => a.commandId === "c1");
    expect(ack.result).toEqual({ sdpAnswer: "v=0 answer" });
    const live = await p1.next("state", (s) => s.state.call.phase === "live");
    expect(live.rev).toBeGreaterThan(ack.rev);
    expect(p1.frames.find((frame) => frame.type === "state" && frame.rev === ack.rev)).toMatchObject({
      state: { call: { phase: "connecting" } },
    });
    expect(p1.frames.indexOf(ack)).toBeLessThan(p1.frames.indexOf(live));
    await p2.next("state", (s) => s.state.call.phase === "live");
    expect(p2.frames.some((f) => f.type === "ack")).toBe(false);
    expect(p2.raw.some((text) => text.includes("v=0 answer"))).toBe(false);
  });

  it("answers a rejected command to its sender", async () => {
    await startBridge();
    const band = await connect({ host: "claude-code", role: "control", id: "band-1" });
    band.command("c1", "remoteLink.mint");
    const rejected = await band.next("rejected");
    expect(rejected).toMatchObject({ commandId: "c1", reason: "not-allowed" });
  });

  it("leaves remoteLink out of the state for the remote-media role, whatever its host", async () => {
    await startBridge();
    const media = await connect(P1);
    const mediaState = await media.next("state");
    expect(Object.hasOwn(mediaState.state, "remoteLink")).toBe(true);
    for (const host of ["phone", "page"]) {
      const remote = await connect();
      remote.hello({ host, role: "remote-media", id: `r-${host}` });
      const state = await remote.next("state");
      expect(Object.hasOwn(state.state, "remoteLink")).toBe(false);
    }
  });

  it("closes with 4002 when a command comes before hello", async () => {
    await startBridge();
    const client = await connect();
    client.command("c1", "call.hangUp");
    expect(await client.closed).toBe(SOCKET_CLOSE.noHello);
  });

  it("closes with 4001 when hello names protocol 2", async () => {
    await startBridge();
    const client = await connect();
    client.hello(P1, 2);
    expect(await client.closed).toBe(SOCKET_CLOSE.protocol);
  });

  it("review focus 5: closes only the sender of an oversized frame, with 1009", async () => {
    await startBridge();
    const big = await connect(P1);
    const p2 = await connect(P2);
    big.send("x".repeat(300_000));
    expect(await big.closed).toBe(1009);
    const from = p2.frames.length;
    p2.command("c1", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer\r\n" });
    await p2.next("state", (s) => s.state.call.phase === "live", from);
  });

  it("review focus 5: closes with 4003 on a frame that is not an envelope, or not JSON", async () => {
    await startBridge();
    const nope = await connect(P1);
    nope.send({ type: "nope" });
    expect(await nope.closed).toBe(SOCKET_CLOSE.invalidFrame);
    const garbage = await connect(P2);
    garbage.send("{not json");
    expect(await garbage.closed).toBe(SOCKET_CLOSE.invalidFrame);
  });

  it("closes abandoned setup without ending another page’s local setup (#256)", async () => {
    const entered = gate();
    const create = gate();
    await startBridge(() => {
      entered.release();
      return create.promise;
    }, NO_RECONNECT_WINDOW);
    const owner = await connect({ ...P1, id: "setup-owner" });
    // This page is still preparing an offer locally and has not sent call.start.
    const watcher = await connect(P2);
    owner.command("c1", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer\r\n" });
    try {
      await entered.promise;
      await watcher.next("state", (frame) => frame.state.call.phase === "connecting");
      owner.close();
      await vi.waitFor(() => {
        expect(events.some((e) => e.kind === "page.socket.closed" && e.ids?.surface === "setup-owner")).toBe(true);
      });
    } finally {
      create.release();
    }
    await vi.waitFor(() => {
      expect(sidebands[0]?.open).toBe(false);
    });
    await watcher.next("state", (frame) => frame.state.call.phase === "idle", 1);
    expect(watcher.frames.some((frame) => frame.type === "state" && frame.state.call.phase === "live")).toBe(false);
    expect(events.filter((e) => e.kind === "call.page-gone").map((e) => e.ids?.surface)).toEqual(["setup-owner"]);
    expect(endedLog()).toEqual([{ by: "page-lost" }]);
    watcher.command("next-start", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 second offer" });
    await watcher.next("ack", (frame) => frame.commandId === "next-start");
    expect(watcher.frames.some((frame) => frame.type === "event" && frame.event.kind === "call.ended")).toBe(false);
    expect(server.stateStore.state.call.phase).toBe("live");
  });

  it("closes the sender's abandoned setup even while another socket shares its surface id", async () => {
    const entered = gate();
    const create = gate();
    await startBridge(() => {
      entered.release();
      return create.promise;
    }, NO_RECONNECT_WINDOW);
    const sender = await connect(P1);
    const watcher = await connect(P1);
    sender.command("abandoned", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" });
    try {
      await entered.promise;
      await watcher.next("state", (frame) => frame.state.call.phase === "connecting");
      sender.close();
      await vi.waitFor(() => {
        expect(events.some((event) => event.kind === "surface.closed" && event.ids?.surface === P1.id)).toBe(true);
      });
    } finally {
      create.release();
    }
    await vi.waitFor(() => { expect(sidebands[0]?.open).toBe(false); });
    await watcher.next("state", (frame) => frame.state.call.phase === "idle", 1);
    // A fresh state reply also drains any earlier broadcasts on the surviving connection.
    const from = watcher.frames.length;
    watcher.hello(P1);
    await watcher.next("state", () => true, from);
    expect(watcher.frames.some((frame) => frame.type === "state" && frame.state.call.phase === "live")).toBe(false);
  });

  it("with no reconnect window, replays the lost-connection refusal without opening another session", async () => {
    const entered = gate();
    const create = gate();
    const createSession = vi.fn(() => {
      entered.release();
      return create.promise;
    });
    await startBridge(createSession, NO_RECONNECT_WINDOW);
    const owner = await connect(P1);
    const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
    owner.command("start", "call.start", offer);
    try {
      await entered.promise;
      owner.close();
      await vi.waitFor(() => {
        expect(server.stateStore.state.call.phase).toBe("idle");
      });
      const reconnected = await connect(P1);
      reconnected.command("start", "call.start", offer, true);
      expect(await reconnected.next("rejected")).toEqual({
        type: "rejected",
        commandId: "start",
        reason: "not-allowed-now",
        message: "The connection to Agent Vox dropped while the call was being set up. Start the call again.",
      });
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(sidebands).toHaveLength(0);
    } finally {
      create.release();
    }
    await vi.waitFor(() => { expect(sidebands[0]?.open).toBe(false); });
  });

  it("refuses replay after an SDP answer write fails without affecting a replacement", async () => {
    const createSession = vi.fn(() => Promise.resolve());
    await startBridge(createSession, NO_RECONNECT_WINDOW);
    const owner = await connect(P1);
    const watcher = await connect(P2);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the mock forwards with the original socket as receiver
    const originalSend = ServerWebSocket.prototype.send;
    const write = vi.spyOn(ServerWebSocket.prototype, "send").mockImplementation(function (this: ServerWebSocket, data, options, callback) {
      if (typeof data === "string" && data.includes('"type":"ack"') && data.includes('"commandId":"unwritten"') && callback !== undefined) {
        callback(new Error("answer write failed"));
        return;
      }
      originalSend.call(this, data, options, callback);
    });
    const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
    const refusal = {
      type: "rejected",
      commandId: "unwritten",
      reason: "not-allowed-now",
      message: "The connection to Agent Vox dropped while the call was being set up. Start the call again.",
    };
    try {
      owner.command("unwritten", "call.start", offer);
      await vi.waitFor(() => { expect(sidebands[0]?.open).toBe(false); });
      await watcher.next("state", (frame) => frame.state.call.phase === "idle", 1);
    } finally {
      write.mockRestore();
    }
    expect(watcher.frames.some((frame) => frame.type === "state" && frame.state.call.phase === "live")).toBe(false);
    expect(createSession).toHaveBeenCalledTimes(1);
    const reconnected = await connect(P1);
    reconnected.command("unwritten", "call.start", offer, true);
    expect(await reconnected.next("rejected")).toEqual(refusal);
    watcher.command("replacement", "call.start", offer);
    await watcher.next("state", (frame) => frame.state.call.phase === "live");
    const from = reconnected.frames.length;
    reconnected.command("unwritten", "call.start", offer, true);
    expect(await reconnected.next("rejected", () => true, from)).toEqual(refusal);
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(sidebands[1]?.open).toBe(true);
  });

  it.each(["HTTP", "WebSocket"] as const)("refuses an expired start replayed over %s after dispatcher eviction", async (transport) => {
    const create = gate();
    const createSession = vi.fn(() => create.promise);
    await startBridge(createSession, { setupReconnectMs: 25 });
    const page = { ...P1, id: "expired-page" };
    const a = await connect(page);
    const b = await connect(P2);
    const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
    const url = new URL(SURFACE_COMMANDS_PATH, wsUrl);
    url.protocol = "http:";
    const command = { type: "command", id: "expired", name: "call.start", args: offer };
    if (transport === "WebSocket") {
      a.send(command);
      await vi.waitFor(() => { expect(createSession).toHaveBeenCalledTimes(1); });
    } else {
      const controller = new AbortController();
      const pending = fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", origin: url.origin },
        body: JSON.stringify({ surface: page, command }),
        signal: controller.signal,
      }).catch((error: unknown) => error);
      await vi.waitFor(() => { expect(createSession).toHaveBeenCalledTimes(1); });
      controller.abort();
      expect(await pending).toMatchObject({ name: "AbortError" });
    }
    a.close();
    await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("idle"); });
    create.release();
    await vi.waitFor(() => { expect(sidebands[0]?.open).toBe(false); });
    b.command("other-call", "call.start", offer);
    await b.next("ack", (frame) => frame.commandId === "other-call");
    // These unrelated outcomes are newer than both starts and exceed the dispatcher's limit.
    for (let i = 0; i < 1_024; i++) b.command(`unrelated-${String(i)}`, "no-such-command");
    await b.next("rejected", (frame) => frame.commandId === "unrelated-1023");
    const beforeResume = b.frames.length;
    b.command("other-call", "call.start", offer, true);
    expect(await b.next("ack", (frame) => frame.commandId === "other-call", beforeResume)).toMatchObject({
      result: { sdpAnswer: "v=0 answer" },
    });
    const resumed = { ...command, resume: true };
    const refusal = {
      type: "rejected", commandId: command.id, reason: "not-allowed-now",
      message: "The connection to Agent Vox dropped while the call was being set up. Start the call again.",
    };
    if (transport === "HTTP") {
      expect((await postJson(url.href, { surface: page, command: resumed })).body).toEqual(refusal);
    } else {
      const replacement = await connect(page);
      replacement.send(resumed);
      expect(await replacement.next("rejected")).toEqual(refusal);
    }
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(sidebands[1]?.open).toBe(true);
  });

  it("regression: a page whose socket drops while connecting and reconnects within the window gets its call (#262)", async () => {
    // Own id: an earlier test's socket closing late is logged here too.
    const PAGE: SurfaceIdentity = { ...P1, id: "blip-page" };
    // Before the reconnect window, the drop cancelled the setup and the replay was refused.
    // The default window is the one in force here: 5 s, long enough for a blip's reconnect.
    expect(SETUP_RECONNECT_MS).toBe(5_000);
    const entered = gate();
    const create = gate();
    const createSession = vi.fn(() => {
      entered.release();
      return create.promise;
    });
    await startBridge(createSession);
    const owner = await connect(PAGE);
    const watcher = await connect(P2);
    const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
    owner.command("start", "call.start", offer);
    try {
      await entered.promise;
      owner.close();
      await vi.waitFor(() => {
        expect(events.some((e) => e.kind === "surface.closed" && e.ids?.surface === PAGE.id)).toBe(true);
      });
    } finally {
      create.release();
    }
    // The session opened while no connection could receive its answer: it waits, still connecting.
    await vi.waitFor(() => { expect(sidebands).toHaveLength(1); });
    expect(server.stateStore.state.call.phase).toBe("connecting");
    expect(sidebands[0]?.open).toBe(true);
    const reconnected = await connect(PAGE);
    reconnected.command("start", "call.start", offer, true);
    expect(await reconnected.next("ack")).toMatchObject({ commandId: "start", result: { sdpAnswer: "v=0 answer" } });
    await watcher.next("state", (frame) => frame.state.call.phase === "live", 1);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(sidebands[0]?.open).toBe(true);
    expect(events.some((e) => e.kind === "call.page-gone")).toBe(false);
  });

  it.each(["HTTP", "WebSocket"] as const)("recovers a start dropped on %s over the other transport", async (initial) => {
    const entered = gate();
    const create = gate();
    const createSession = vi.fn(() => {
      entered.release();
      return create.promise;
    });
    await startBridge(createSession);
    const page = { ...P1, id: "cross-transport-page" };
    const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
    const command = { type: "command", id: "start", name: "call.start", args: offer };
    const url = new URL(SURFACE_COMMANDS_PATH, wsUrl);
    url.protocol = "http:";
    const controller = new AbortController();
    const responseEvents = vi.spyOn(ServerResponse.prototype, "emit");
    try {
      if (initial === "HTTP") {
        const pending = fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", origin: url.origin },
          body: JSON.stringify({ surface: page, command }),
          signal: controller.signal,
        }).catch((error: unknown) => error);
        await entered.promise;
        controller.abort();
        expect(await pending).toMatchObject({ name: "AbortError" });
        await vi.waitFor(() => {
          expect(responseEvents.mock.calls.some(([event]) => event === "close")).toBe(true);
        });
        const replacement = await connect(page);
        replacement.command(command.id, "call.start", offer, true);
        create.release();
        expect(await replacement.next("ack")).toMatchObject({ commandId: command.id, result: { sdpAnswer: "v=0 answer" } });
      } else {
        const socket = await connect(page);
        socket.command(command.id, "call.start", offer);
        await entered.promise;
        socket.close();
        await vi.waitFor(() => {
          expect(events.some((event) => event.kind === "surface.closed" && event.ids?.surface === page.id)).toBe(true);
        });
        const replacement = postJson(url.href, { surface: page, command: { ...command, resume: true } });
        create.release();
        expect((await replacement).body).toMatchObject({ type: "ack", commandId: command.id, result: { sdpAnswer: "v=0 answer" } });
      }
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(sidebands[0]?.open).toBe(true);
      expect(server.stateStore.state.call.phase).toBe("live");
    } finally {
      responseEvents.mockRestore();
      controller.abort();
      create.release();
    }
  });

  it("a replay from a new connection of the same page takes the answer over before the old one closes", async () => {
    // Own id: an earlier test's socket closing late is logged here too.
    const PAGE: SurfaceIdentity = { ...P1, id: "handover-page" };
    const entered = gate();
    const create = gate();
    const createSession = vi.fn(() => {
      entered.release();
      return create.promise;
    });
    await startBridge(createSession, NO_RECONNECT_WINDOW);
    const stale = await connect(PAGE);
    const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
    stale.command("start", "call.start", offer);
    let fresh: TestClient;
    try {
      await entered.promise;
      fresh = await connect(PAGE);
      fresh.command("start", "call.start", offer, true);
      expect(await stale.next("rejected")).toEqual({
        type: "rejected", commandId: "start", reason: "superseded",
        message: "Another connection took over this call setup.",
      });
    } finally {
      create.release();
    }
    expect(await fresh.next("ack")).toMatchObject({ commandId: "start", result: { sdpAnswer: "v=0 answer" } });
    await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("live"); });
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(sidebands[0]?.open).toBe(true);
  });

  it("a replay takes over an answer whose write to the old connection is still in flight, and that write failing later is ignored", async () => {
    const createSession = vi.fn(() => Promise.resolve());
    await startBridge(createSession, NO_RECONNECT_WINDOW);
    const PAGE: SurfaceIdentity = { ...P1, id: "inflight-page" };
    const stale = await connect(PAGE);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the mock forwards with the original socket as receiver
    const originalSend = ServerWebSocket.prototype.send;
    const writing = gate();
    let failWrite: (() => void) | undefined;
    const write = vi.spyOn(ServerWebSocket.prototype, "send").mockImplementation(function (this: ServerWebSocket, data, options, callback) {
      // Only the first write of the answer hangs: that is the stale connection's.
      if (failWrite === undefined && typeof data === "string" && data.includes('"type":"ack"') && data.includes('"commandId":"inflight"') && callback !== undefined) {
        failWrite = () => { callback(new Error("answer write failed")); };
        writing.release();
        return;
      }
      originalSend.call(this, data, options, callback);
    });
    const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
    try {
      stale.command("inflight", "call.start", offer);
      await writing.promise;
      expect(server.stateStore.state.call.phase).toBe("connecting");
      const fresh = await connect(PAGE);
      fresh.command("inflight", "call.start", offer, true);
      expect(await fresh.next("ack")).toMatchObject({ commandId: "inflight", result: { sdpAnswer: "v=0 answer" } });
      await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("live"); });
      failWrite?.();
    } finally {
      write.mockRestore();
    }
    expect(server.stateStore.state.call.phase).toBe("live");
    expect(sidebands[0]?.open).toBe(true);
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it("a superseded write callback cannot establish a call while the replacement answer is unwritten", async () => {
    await startBridge();
    const stale = await connect(P1);
    const fresh = await connect(P1);
    const staleWrite = gate();
    const freshWrite = gate();
    let finishStale: (() => void) | undefined;
    let finishFresh: (() => void) | undefined;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- forward with the original socket as receiver
    const originalSend = ServerWebSocket.prototype.send;
    const write = vi.spyOn(ServerWebSocket.prototype, "send").mockImplementation(function (this: ServerWebSocket, data, options, callback) {
      if (typeof data === "string" && data.includes('"type":"ack"') && data.includes('"commandId":"superseded"') && callback !== undefined) {
        if (finishStale === undefined) {
          finishStale = () => { callback(); };
          staleWrite.release();
        } else {
          finishFresh = () => { originalSend.call(this, data, options, callback); };
          freshWrite.release();
        }
        return;
      }
      originalSend.call(this, data, options, callback);
    });
    try {
      const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
      stale.command("superseded", "call.start", offer);
      await staleWrite.promise;
      fresh.command("superseded", "call.start", offer, true);
      await freshWrite.promise;
      finishStale?.();
      await Promise.resolve();
      expect(server.stateStore.state.call.phase).toBe("connecting");
      finishFresh?.();
      expect(await fresh.next("ack")).toMatchObject({ commandId: "superseded" });
      await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("live"); });
    } finally {
      write.mockRestore();
    }
  });

  it("a replay inside the window is refused when the terminal hung up the unanswered session meanwhile", async () => {
    // Own id: an earlier test's socket closing late is logged here too.
    const PAGE: SurfaceIdentity = { ...P1, id: "hung-up-page" };
    const entered = gate();
    const create = gate();
    const createSession = vi.fn(() => {
      entered.release();
      return create.promise;
    });
    await startBridge(createSession);
    const owner = await connect(PAGE);
    const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
    owner.command("start", "call.start", offer);
    try {
      await entered.promise;
      owner.close();
      await vi.waitFor(() => {
        expect(events.some((e) => e.kind === "surface.closed" && e.ids?.surface === PAGE.id)).toBe(true);
      });
    } finally {
      create.release();
    }
    await vi.waitFor(() => { expect(sidebands).toHaveLength(1); });
    expect(await server.endVoice()).toBe(true);
    await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("idle"); });
    const reconnected = await connect(PAGE);
    reconnected.command("start", "call.start", offer, true);
    // Not the closed session's SDP: the page would wait on a call that no longer exists.
    expect(await reconnected.next("rejected")).toEqual({
      type: "rejected",
      commandId: "start",
      reason: "not-allowed-now",
      message: "The connection to Agent Vox dropped while the call was being set up. Start the call again.",
    });
    expect(reconnected.frames.some((frame) => frame.type === "ack")).toBe(false);
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it("an unwritten answer can be replayed after the established-call grace period but inside its setup window", async () => {
    // Own id: an earlier test's socket closing late is logged here too.
    const PAGE: SurfaceIdentity = { ...P1, id: "opened-page" };
    await startBridge(undefined, { setupReconnectMs: 10_000 });
    const owner = await connect(PAGE);
    const watcher = await connect({ ...P2, id: "opened-watcher" });
    const write = holdAnswerWrite("opened");
    const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
    try {
      owner.command("opened", "call.start", offer);
      await write.held;
      // Fake from before the drop so both grace periods can be distinguished.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      owner.close();
      await vi.waitFor(() => {
        expect(events.some((e) => e.kind === "page.socket.closed" && e.ids?.surface === PAGE.id)).toBe(true);
      });
    } catch (error) {
      vi.useRealTimers();
      throw error;
    } finally {
      write.restore();
    }
    vi.advanceTimersByTime(5_001);
    expect(server.stateStore.state.call.phase).toBe("connecting");
    expect(sidebands[0]?.open).toBe(true);
    const reconnected = await connect(PAGE);
    reconnected.command("opened", "call.start", offer, true);
    expect(await reconnected.next("ack")).toMatchObject({ commandId: "opened", result: { sdpAnswer: "v=0 answer" } });
    await watcher.next("state", (frame) => frame.state.call.phase === "live", 1);
    // Taking over the answer cancels the setup reconnect timer.
    vi.advanceTimersByTime(10_000);
    vi.useRealTimers();
    expect(server.stateStore.state.call.phase).toBe("live");
    expect(sidebands[0]?.open).toBe(true);
    expect(endedLog()).toEqual([]);
  });

  it("refuses the original socket start when its SDP answer is voided before writing", async () => {
    await startBridge();
    const owner = await connect(P1);
    const nextOwner = await connect(P2);
    onEvent = (event) => {
      if (event.kind === "surface.ack" && event.ids?.command === "voided") void server.endVoice();
    };
    const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
    owner.command("voided", "call.start", offer);
    expect(await owner.next("rejected")).toEqual({
      type: "rejected", commandId: "voided", reason: "not-allowed-now",
      message: "The connection to Agent Vox dropped while the call was being set up. Start the call again.",
    });
    expect(owner.frames.some((frame) => frame.type === "ack")).toBe(false);
    nextOwner.command("replacement", "call.start", offer);
    expect(await nextOwner.next("ack")).toMatchObject({ commandId: "replacement" });
    owner.command("voided", "call.start", offer);
    await owner.next("rejected", (frame) => frame.commandId === "voided", owner.frames.length);
    expect(server.stateStore.state.call.phase).toBe("live");
    expect(sidebands.map((sideband) => sideband.open)).toEqual([false, true]);
  });

  it("a replay is refused when the session was hung up while a dropped connection still held its answer", async () => {
    // Own id: an earlier test's socket closing late is logged here too.
    const PAGE: SurfaceIdentity = { ...P1, id: "held-voided-page" };
    await startBridge();
    const owner = await connect(PAGE);
    const write = holdAnswerWrite("held");
    const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
    try {
      owner.command("held", "call.start", offer);
      await write.held;
      // A half-open socket: the write is buffered, the hang-up comes first, the drop is seen later.
      expect(await server.endVoice()).toBe(true);
      owner.close();
      await vi.waitFor(() => {
        expect(events.some((e) => e.kind === "surface.closed" && e.ids?.surface === PAGE.id)).toBe(true);
      });
    } finally {
      write.restore();
    }
    await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("idle"); });
    const reconnected = await connect(PAGE);
    reconnected.command("held", "call.start", offer, true);
    expect(await reconnected.next("rejected")).toEqual({
      type: "rejected",
      commandId: "held",
      reason: "not-allowed-now",
      message: "The connection to Agent Vox dropped while the call was being set up. Start the call again.",
    });
    expect(reconnected.frames.some((frame) => frame.type === "ack")).toBe(false);
  });

  it("a replay on a new connection is refused when the hung-up session's answer is still held by a half-open one", async () => {
    // Own id: an earlier test's socket closing late is logged here too.
    const PAGE: SurfaceIdentity = { ...P1, id: "half-open-page" };
    await startBridge();
    const stale = await connect(PAGE);
    const write = holdAnswerWrite("half-open");
    const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
    try {
      stale.command("half-open", "call.start", offer);
      await write.held;
      // The bridge still sees the stale connection as open: the page's side noticed the drop first.
      expect(await server.endVoice()).toBe(true);
      await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("idle"); });
    } finally {
      write.restore();
    }
    const fresh = await connect(PAGE);
    fresh.command("half-open", "call.start", offer, true);
    expect(await fresh.next("rejected")).toEqual({
      type: "rejected",
      commandId: "half-open",
      reason: "not-allowed-now",
      message: "The connection to Agent Vox dropped while the call was being set up. Start the call again.",
    });
    expect(fresh.frames.some((frame) => frame.type === "ack")).toBe(false);
  });

  it("a page whose socket drops after its session opened and never returns leaves one page-lost ending", async () => {
    // Own id: an earlier test's socket closing late is logged here too.
    const PAGE: SurfaceIdentity = { ...P1, id: "vanished-page" };
    // Keep the provider session open after the reconnect window closes.
    const providerClose = gate();
    sidebandCloseDelay = providerClose.promise;
    await startBridge();
    const owner = await connect(PAGE);
    const write = holdAnswerWrite("vanished");
    try {
      owner.command("vanished", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" });
      await write.held;
      // The reconnect window starts at this close.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      owner.close();
      await vi.waitFor(() => {
        expect(events.some((e) => e.kind === "page.socket.closed" && e.ids?.surface === PAGE.id)).toBe(true);
      });
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
      vi.advanceTimersByTime(5_000);
    } finally {
      vi.useRealTimers();
      write.restore();
      providerClose.release();
    }
    await vi.waitFor(() => { expect(sidebands[0]?.open).toBe(false); });
    await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("idle"); });
    expect(endedLog()).toEqual([{ by: "page-lost" }]);
    expect(events.find((event) => event.kind === "call.ended")?.ids).toMatchObject({ surface: PAGE.id, call: "live_1" });
  });

  it("a reconnect after the window gets the lost-connection refusal and leaves no voice session open", async () => {
    // Own id: an earlier test's socket closing late is logged here too.
    const PAGE: SurfaceIdentity = { ...P1, id: "late-page" };
    const createSession = vi.fn(() => Promise.resolve());
    await startBridge(createSession, { setupReconnectMs: 500 });
    const owner = await connect(PAGE);
    const offer = { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" };
    // The answer is never written: the socket is gone before the session opens.
    const entered = gate();
    const create = gate();
    createSession.mockImplementationOnce(() => {
      entered.release();
      return create.promise;
    });
    owner.command("late", "call.start", offer);
    try {
      await entered.promise;
      owner.close();
      await vi.waitFor(() => {
        expect(events.some((e) => e.kind === "surface.closed" && e.ids?.surface === PAGE.id)).toBe(true);
      });
    } finally {
      create.release();
    }
    // The billed session opens inside the window and waits for a reconnect that never comes.
    await vi.waitFor(() => { expect(sidebands).toHaveLength(1); });
    expect(server.stateStore.state.call.phase).toBe("connecting");
    expect(sidebands[0]?.open).toBe(true);
    await vi.waitFor(() => { expect(sidebands[0]?.open).toBe(false); }, { timeout: 2_000 });
    await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("idle"); });
    expect(endedLog()).toEqual([{ by: "page-lost" }]);
    const reconnected = await connect(PAGE);
    reconnected.command("late", "call.start", offer, true);
    expect(await reconnected.next("rejected")).toEqual({
      type: "rejected",
      commandId: "late",
      reason: "not-allowed-now",
      message: "The connection to Agent Vox dropped while the call was being set up. Start the call again.",
    });
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(sidebands.map((sideband) => sideband.open)).toEqual([false]);
  });

  it("keeps another page's queued start when the opening page leaves", async () => {
    const entered = gate();
    const create = gate();
    await startBridge(() => {
      entered.release();
      return create.promise;
    }, NO_RECONNECT_WINDOW);
    const owner = await connect({ ...P1, id: "departing-owner" });
    const nextOwner = await connect({ ...P2, id: "next-owner" });
    owner.command("first-start", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 first offer" });
    try {
      await entered.promise;
      nextOwner.command("next-start", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 next offer" });
      await vi.waitFor(() => {
        expect(events.some((e) => e.kind === "surface.command" && e.ids?.command === "next-start")).toBe(true);
      });
      owner.close();
      await vi.waitFor(() => {
        expect(events.some((e) => e.kind === "page.socket.closed" && e.ids?.surface === "departing-owner")).toBe(true);
      });
    } finally {
      create.release();
    }
    expect((await nextOwner.next("ack", (frame) => frame.commandId === "next-start")).result).toEqual({
      sdpAnswer: "v=0 answer",
    });
    expect(sidebands.map((sideband) => sideband.open)).toEqual([false, true]);
    expect(events.filter((e) => e.kind === "voice.started").map((e) => e.ids?.surface)).toEqual(["next-owner"]);
    expect(events.filter((e) => e.kind === "call.ended").map((e) => ({ surface: e.ids?.surface, data: e.data })))
      .toEqual([{ surface: "departing-owner", data: { by: "page-lost" } }]);
    expect(nextOwner.frames.some((frame) => frame.type === "event" && frame.event.kind === "call.ended")).toBe(false);
  });

  it("hangs up 5 s after the call owner's socket closes, unless it reconnects in time", async () => {
    await startBridge();
    const owner = await connect(P1);
    owner.command("c1", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer\r\n" });
    await owner.next("ack");
    /** How many times the bridge noted p1's last socket closing. */
    const goneNotes = (): number =>
      events.filter((e) => e.kind === "page.socket.closed" && e.ids?.surface === "p1" && (e.data as { holdsCall: boolean }).holdsCall).length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    owner.close();
    await vi.waitFor(() => {
      expect(goneNotes()).toBe(1);
    });
    vi.advanceTimersByTime(4_000);
    const back = await connect(P1);
    vi.advanceTimersByTime(2_000);
    expect(server.stateStore.state.call.phase).toBe("live");
    back.close();
    await vi.waitFor(() => {
      expect(goneNotes()).toBe(2);
    });
    vi.advanceTimersByTime(5_000);
    await vi.waitFor(() => {
      expect(server.stateStore.state.call.phase).toBe("idle");
    });
    expect(sidebands[0]?.open).toBe(false);
  });

  it("disarms the established call's page-loss timer as shutdown begins", async () => {
    await startBridge();
    const owner = await connect(P1);
    owner.command("start", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" });
    await owner.next("ack");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    owner.close();
    await vi.waitFor(() => {
      expect(events.some((e) => e.kind === "page.socket.closed" && e.ids?.surface === P1.id)).toBe(true);
    });
    expect(vi.getTimerCount()).toBe(1);
    const shutdown = server.close();
    expect.soft(vi.getTimerCount()).toBe(0);
    await shutdown;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not rearm the page-loss timer if the owner disconnects during shutdown", async () => {
    const providerClose = gate();
    sidebandCloseDelay = providerClose.promise;
    await startBridge();
    const owner = await connect(P1);
    owner.command("start", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" });
    await owner.next("ack");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const shutdown = server.close();
    try {
      await vi.waitFor(() => {
        expect(sidebands[0]?.sent.some((event) => event.type === "session.close")).toBe(true);
      });
      const timersBeforeDisconnect = vi.getTimerCount();
      owner.close();
      await vi.waitFor(() => {
        expect(events.some((e) => e.kind === "page.socket.closed" && e.ids?.surface === P1.id)).toBe(true);
      });
      expect(vi.getTimerCount()).toBe(timersBeforeDisconnect);
    } finally {
      providerClose.release();
      await shutdown;
    }
  });

  it("sends events to greeted surfaces: a call ended from the terminal", async () => {
    await startBridge();
    const owner = await connect(P1);
    owner.command("c1", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer\r\n" });
    await owner.next("ack");
    await server.endVoice(null);
    const event = await owner.next("event");
    expect(event.event).toEqual({ kind: "call.ended", by: "terminal" });
    expect(endedLog()).toEqual([{ by: "terminal" }]);
  });

  it("regression: accepted say diagnostics redact OpenAI key shapes before reaching a surface", async () => {
    await startBridge();
    const client = await connect(P1);
    client.command("start-1", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer\r\n" });
    await client.next("ack", (frame) => frame.commandId === "start-1");
    const fakeKey = "sk-proj-0000000000000000NOTAREALKEY";

    expect(
      await postJson(`${httpUrl}/api/tools/say`, {
        text: `Reply with ${fakeKey}.`,
        replyToken: TEST_REPLY_TOKEN,
      }),
    ).toEqual({
      status: 200,
      body: { ok: true, outcome: "sent" },
    });
    const diagnostic = await client.next(
      "event",
      (frame) => frame.event.kind === "log" && frame.event.message.startsWith("say: "),
    );

    expect(diagnostic.event).toEqual({
      kind: "log",
      level: "info",
      message: "say: Reply with [redacted:openai-key].",
    });
    expect(JSON.stringify(diagnostic)).not.toContain(fakeKey);
  });

  /** The `by` of every `call.ended` the bridge logged. */
  function endedLog(): unknown[] {
    return events.filter((e) => e.kind === "call.ended").map((e) => e.data);
  }

  it("regression: a hang-up pressed on the page tells every page it was the page, as the log does", async () => {
    await startBridge();
    const owner = await connect(P1);
    const watcher = await connect(P2);
    owner.command("c1", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer\r\n" });
    await owner.next("ack");
    owner.command("c2", "call.hangUp");
    expect((await watcher.next("event")).event).toEqual({ kind: "call.ended", by: "page" });
    expect((await owner.next("event")).event).toEqual({ kind: "call.ended", by: "page" });
    expect(endedLog()).toEqual([{ by: "page" }]);
  });

  it("a hang-up pressed from the terminal's control surface is told to pages as the terminal", async () => {
    await startBridge();
    const owner = await connect(P1);
    const band = await connect({ host: "claude-code", role: "control", id: "band-1" });
    owner.command("c1", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer\r\n" });
    await owner.next("ack");
    band.command("c2", "call.hangUp");
    expect((await owner.next("event")).event).toEqual({ kind: "call.ended", by: "terminal" });
    expect(endedLog()).toEqual([{ by: "terminal" }]);
  });

  it("a hang-up the voice agent speaks is told to pages as the agent, as the log records it", async () => {
    await startBridge();
    const owner = await connect(P1);
    const watcher = await connect(P2);
    owner.command("c1", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer\r\n" });
    await owner.next("ack");
    // A trigger phrase counts only when the user's speech backs it.
    sidebands[0]?.receive({ type: "session.input_transcript.delta", event_id: "i1", delta: "Goodbye for now. ", start_ms: 0, end_ms: 500 });
    sidebands[0]?.receive({ type: "session.output_transcript.delta", event_id: "o1", delta: "Hanging up. ", start_ms: 600, end_ms: 900 });
    // The spoken phrase also reaches pages as a caption; the ending follows once it has played.
    const ended = await watcher.next("event", (frame) => frame.event.kind === "call.ended");
    expect(ended.event).toEqual({ kind: "call.ended", by: "agent" });
    expect(endedLog()).toEqual([{ by: "agent" }]);
  });

  it("regression: a call ended because its page was lost is not attributed to the terminal", async () => {
    await startBridge();
    // Own ids: an earlier test's page closing late is logged here too, and must not stand in for this one's.
    const owner = await connect({ host: "page", role: "media", id: "lost-owner" });
    const watcher = await connect({ host: "page", role: "media", id: "lost-watcher" });
    owner.command("c1", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer\r\n" });
    await owner.next("ack");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    owner.close();
    await vi.waitFor(() => {
      expect(events.some((e) => e.kind === "page.socket.closed" && e.ids?.surface === "lost-owner")).toBe(true);
    });
    vi.advanceTimersByTime(5_000);
    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(endedLog()).toEqual([{ by: "page-lost" }]);
    });
    expect((await watcher.next("event")).event).toEqual({ kind: "call.ended", by: "page-lost" });
    expect(endedLog()).toEqual([{ by: "page-lost" }]);
  });
});

describe("SurfaceSocket timing, mounted alone", () => {
  const IDLE: BridgeState = {
    call: { phase: "idle", media: null, placement: null },
    muted: false,
    session: null,
    agent: { requests: [], lastEnded: null },
    permission: null,
    remoteLink: null,
    features: { remoteLinks: false, voice: { missing: [] } },
  };
  let running: RunningServer | null = null;
  let socket: SurfaceSocket | null = null;
  const clients: TestClient[] = [];

  async function mount(opts: { heartbeatMs?: number; helloTimeoutMs?: number }, state: BridgeState = IDLE): Promise<string> {
    const store = new BridgeStateStore(state, "r_000001");
    const dispatch = (): Promise<CommandAnswer> => Promise.resolve({ type: "ack", commandId: "c", rev: 0 });
    socket = new SurfaceSocket({ store, dispatch, ...opts });
    const router = new Router();
    socket.register(router);
    running = await listen(router);
    return `${running.baseUrl.replace("http", "ws")}${SURFACE_SOCKET_PATH}`;
  }

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    socket?.close();
    await running?.close();
    running = null;
    socket = null;
  });

  it("sends a pending phone handover only to a page that asks for it", async () => {
    const url = await mount({}, { ...IDLE, call: { phase: "live", media: "laptop", placement: null, phoneHandover: "pending" } });
    const older = await TestClient.open(url);
    const page = await TestClient.open(`${url}?phoneHandover=1`);
    clients.push(older, page);
    older.hello(P1);
    page.hello(P2);
    expect((await older.next("state")).state.call).toEqual({ phase: "live", media: "laptop", placement: null });
    expect((await page.next("state")).state.call).toEqual({ phase: "live", media: "laptop", placement: null, phoneHandover: "pending" });
  });

  it("sends a heartbeat frame every heartbeatMs", async () => {
    const url = await mount({ heartbeatMs: 50 });
    const client = await TestClient.open(url);
    clients.push(client);
    client.hello(P1);
    expect(await client.next("heartbeat")).toEqual({ type: "heartbeat", everyMs: 50 });
  });

  it("closes with 4002 when no hello arrives in time", async () => {
    const url = await mount({ helloTimeoutMs: 50 });
    const client = await TestClient.open(url);
    clients.push(client);
    expect(await client.closed).toBe(SOCKET_CLOSE.noHello);
  });

  it("counts connections per surface id, so a second tab's close is not the surface leaving", async () => {
    const url = await mount({});
    const first = await TestClient.open(url);
    const second = await TestClient.open(url);
    clients.push(first, second);
    first.hello(P1);
    second.hello(P1);
    await first.next("state");
    await second.next("state");
    expect(socket?.hasSurface("p1")).toBe(true);
    first.close();
    await first.closed;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(socket?.hasSurface("p1")).toBe(true);
    second.close();
    await vi.waitFor(() => {
      expect(socket?.hasSurface("p1")).toBe(false);
    });
  });

  it("closes every connection when the socket closes", async () => {
    const url = await mount({});
    const client = await TestClient.open(url);
    clients.push(client);
    client.hello(P1);
    await client.next("state");
    socket?.close();
    expect(await client.closed).toBe(1001);
  });
});
