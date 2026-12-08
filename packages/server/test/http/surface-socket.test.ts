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
 * @see https://www.rfc-editor.org/rfc/rfc6455#section-7.4 (close codes; 1009 "message too big")
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Envelopes", "Transports")
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 12)
 */
import { mkdtempSync } from "node:fs";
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
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandAnswer } from "../../src/bridge/commands.js";
import { BridgeStateStore } from "../../src/bridge/state-store.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { Router } from "../../src/http/router.js";
import { SURFACE_SOCKET_PATH, SurfaceSocket } from "../../src/http/surface-socket.js";
import type { LiveSessionDeps, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { AgentVoxServer } from "../../src/server.js";
import { listen, type RunningServer } from "./helpers.js";
import { privateHome } from "../support/private-home.js";

/** A sideband that records what the bridge sent and drops once the session asks to close. */
class FakeSideband implements SidebandLike {
  /** The fake transport accepts appends immediately unless a test holds it connecting. */
  isOpen = true;
  readonly #onClose: (() => void)[] = [];
  readonly #messages: ((event: unknown) => void)[] = [];
  readonly sent: ConnectClientEvent[] = [];
  open = true;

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
    if (event.type === "session.close") this.close();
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

  static async open(url: string): Promise<TestClient> {
    const ws = new WebSocket(url);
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

  command(id: string, name: string, args: unknown = {}): void {
    this.send({ type: "command", id, name, args });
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

const P1: SurfaceIdentity = { host: "page", role: "media", id: "p1" };
const P2: SurfaceIdentity = { host: "page", role: "media", id: "p2" };

describe("the surface socket on the assembled bridge", () => {
  let server: AgentVoxServer;
  let wsUrl: string;
  let sidebands: FakeSideband[];
  /** Everything the bridge logged, so a test can see that it noticed a socket close. */
  let events: EmitInput<EventKind>[];
  const clients: TestClient[] = [];

  async function startBridge(): Promise<void> {
    sidebands = [];
    events = [];
    let created = 0;
    const deps: LiveSessionDeps = {
      createSession: () => {
        created += 1;
        return Promise.resolve({ session: { id: `live_${String(created)}` }, transport: { type: "webrtc", sdp: "v=0 answer" } });
      },
      connect: () => {
        const sideband = new FakeSideband();
        sidebands.push(sideband);
        return sideband;
      },
    };
    server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
      publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
      home: privateHome(),
      liveSessionDeps: deps,
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
      emit: (event) => {
        events.push(event);
      },
    });
    wsUrl = `ws://127.0.0.1:${String(await server.listen())}${SURFACE_SOCKET_PATH}`;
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

  it("sends inference and a phone handover only to a page that asked for each", async () => {
    await startBridge();
    const old = await connect(P1);
    const current = await TestClient.open(`${wsUrl}?callDrop=1&inference=1&phoneHandover=1`);
    clients.push(current);
    current.hello(P2);
    await current.next("state");
    const onlyInference = await TestClient.open(`${wsUrl}?inference=1`);
    clients.push(onlyInference);
    onlyInference.hello({ ...P2, id: "page-3" });
    await onlyInference.next("state");
    const live = { phase: "live", media: "laptop", placement: null } as const;
    server.stateStore.set({ ...server.stateStore.state, call: { ...live, inference: "standby", phoneHandover: "pending" } });
    const rev = server.stateStore.rev;
    // A strict older page would reject either field, so it gets neither.
    expect((await old.next("state", (frame) => frame.rev === rev)).state.call).toEqual(live);
    expect((await current.next("state", (frame) => frame.rev === rev)).state.call).toEqual({ ...live, inference: "standby", phoneHandover: "pending" });
    expect((await onlyInference.next("state", (frame) => frame.rev === rev)).state.call).toEqual({ ...live, inference: "standby" });
  });

  it("tells an opted-in page when GPT-Live pauses and resumes the call, and forgets standby when the call ends", async () => {
    await startBridge();
    const page = await TestClient.open(`${wsUrl}?inference=1`);
    clients.push(page);
    page.hello(P1);
    await page.next("state");
    page.command("c1", "call.start", { sdpOffer: "v=0 offer\r\n" });
    await page.next("ack", (a) => a.commandId === "c1");
    /** The call as the page last received it once it reads `match`. */
    const callWhen = async (match: (call: BridgeState["call"]) => boolean) =>
      (await page.next("state", (frame) => match(frame.state.call))).state.call;
    // A live call is awake until GPT-Live says otherwise.
    expect(await callWhen((call) => call.phase === "live")).toMatchObject({ phase: "live", inference: "active" });
    const from = page.frames.length;
    sidebands[0]?.receive({ type: "session.paused", event_id: "p1" });
    expect((await page.next("state", (frame) => frame.state.call.inference === "standby", from)).state.call.phase).toBe("live");
    sidebands[0]?.receive({ type: "session.resumed", event_id: "r1" });
    expect((await page.next("state", (frame) => frame.state.call.inference === "active", from)).state.call.phase).toBe("live");
    sidebands[0]?.receive({ type: "session.paused", event_id: "p2" });
    await page.next("state", (frame) => frame.state.call.inference === "standby", page.frames.length - 1);
    page.command("c2", "call.hangUp");
    // A call that ended in standby must not leave the page showing standby, whichever of the
    // bridge's guards (state derivation, the reset on call end) stops it.
    const ended = (await page.next("state", (frame) => frame.state.call.phase === "idle", from)).state.call;
    expect(ended.inference).toBeUndefined();
    expect(server.stateStore.state.call.inference).toBeUndefined();
  });

  it("starts a replacement call awake even when the call it replaced was in standby", async () => {
    await startBridge();
    const page = await TestClient.open(`${wsUrl}?inference=1`);
    clients.push(page);
    page.hello(P1);
    await page.next("state");
    page.command("c1", "call.start", { sdpOffer: "v=0 offer\r\n" });
    await page.next("ack", (a) => a.commandId === "c1");
    sidebands[0]?.receive({ type: "session.paused", event_id: "p1" });
    await page.next("state", (frame) => frame.state.call.inference === "standby");
    page.command("c2", "call.start", { sdpOffer: "v=0 offer\r\n" });
    await page.next("ack", (a) => a.commandId === "c2");
    await vi.waitFor(() => {
      expect(sidebands).toHaveLength(2);
    });
    expect(server.stateStore.state.call).toMatchObject({ phase: "live", inference: "active" });
    // The replaced session's late pause belongs to no live call and changes nothing.
    sidebands[0]?.receive({ type: "session.paused", event_id: "late" });
    expect(server.stateStore.state.call.inference).toBe("active");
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
    p1.command("c1", "call.start", { sdpOffer: "v=0 offer\r\n" });
    const ack = await p1.next("ack", (a) => a.commandId === "c1");
    expect(ack.result).toEqual({ sdpAnswer: "v=0 answer" });
    const live = await p1.next("state", (s) => s.state.call.phase === "live");
    expect(live.rev).toBeLessThanOrEqual(ack.rev);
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
    p2.command("c1", "call.start", { sdpOffer: "v=0 offer\r\n" });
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

  it("hangs up 5 s after the call owner's socket closes, unless it reconnects in time", async () => {
    await startBridge();
    const owner = await connect(P1);
    owner.command("c1", "call.start", { sdpOffer: "v=0 offer\r\n" });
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

  it("sends events to greeted surfaces: a call ended from the terminal", async () => {
    await startBridge();
    const owner = await connect(P1);
    owner.command("c1", "call.start", { sdpOffer: "v=0 offer\r\n" });
    await owner.next("ack");
    await server.endVoice(null);
    const event = await owner.next("event");
    expect(event.event).toEqual({ kind: "call.ended", by: "terminal" });
    expect(endedLog()).toEqual([{ by: "terminal" }]);
  });

  /** The `by` of every `call.ended` the bridge logged. */
  function endedLog(): unknown[] {
    return events.filter((e) => e.kind === "call.ended").map((e) => e.data);
  }

  it("regression: a hang-up pressed on the page tells every page it was the page, as the log does", async () => {
    await startBridge();
    const owner = await connect(P1);
    const watcher = await connect(P2);
    owner.command("c1", "call.start", { sdpOffer: "v=0 offer\r\n" });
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
    owner.command("c1", "call.start", { sdpOffer: "v=0 offer\r\n" });
    await owner.next("ack");
    band.command("c2", "call.hangUp");
    expect((await owner.next("event")).event).toEqual({ kind: "call.ended", by: "terminal" });
    expect(endedLog()).toEqual([{ by: "terminal" }]);
  });

  it("a hang-up the voice agent speaks is told to pages as the agent, as the log records it", async () => {
    await startBridge();
    const owner = await connect(P1);
    const watcher = await connect(P2);
    owner.command("c1", "call.start", { sdpOffer: "v=0 offer\r\n" });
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
    owner.command("c1", "call.start", { sdpOffer: "v=0 offer\r\n" });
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

  async function mount(opts: { heartbeatMs?: number; helloTimeoutMs?: number }): Promise<string> {
    const store = new BridgeStateStore(IDLE, "r_000001");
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
