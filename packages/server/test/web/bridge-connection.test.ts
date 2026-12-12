/**
 * Unit tests for the page's connection to the bridge, over a fake socket and hand-driven timers:
 * the `hello` handshake, following confirmed state by `run` and `rev`, holding commands until the
 * connection is usable, settling them from `ack` and `rejected`, reconnecting with backoff, never
 * carrying a command across a bridge restart (review focus 4), and judging the link lost from
 * missed heartbeats. Expected values follow the plan's rules for `BridgeConnection` and the
 * surface contract's envelopes.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 14; review focus 4)
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Envelopes")
 */
import { describe, expect, it } from "vitest";
import type { BridgeState, ReceivedSurfaceEventBody, SurfaceIdentity } from "@agtvox/contracts";
import {
  BridgeConnection,
  RECONNECT_DELAYS_MS,
  type CommandOutcome,
  type LinkState,
  type SocketLike,
} from "../../src/web/bridge-connection.js";

const SURFACE: SurfaceIdentity = { host: "page", role: "media", id: "p1" };
const URL = "ws://127.0.0.1:7444/api/surface";

const IDLE: BridgeState = {
  call: { phase: "idle", media: null, placement: null },
  muted: false,
  session: null,
  agent: { requests: [], lastEnded: null },
  permission: null,
  remoteLink: null,
  features: { remoteLinks: false, voice: { missing: [] } },
};
const LIVE: BridgeState = { ...IDLE, call: { phase: "live", media: "laptop", placement: null } };

/** A socket the test drives from the bridge's side. */
class FakeSocket implements SocketLike {
  readonly sent: unknown[] = [];
  readyState = 0;
  closedWith: number | undefined | null = null;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number): void {
    this.closedWith = code;
    this.readyState = 3;
  }

  /** The connection opened. */
  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  /** The bridge sent `frame` (an object, or raw text). */
  receive(frame: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data: typeof frame === "string" ? frame : JSON.stringify(frame) }));
  }
  /** The connection closed from the bridge's side or the network. */
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.(new CloseEvent("close", { code }));
  }
  /** Commands sent on this socket (everything but `hello`). */
  commands(): unknown[] {
    return this.sent.filter((f) => (f as { type: string }).type === "command");
  }
}

/** Timers on a clock the test advances by hand. */
class FakeClock {
  now = 0;
  #timers: { at: number; fn: () => void; live: boolean }[] = [];

  setTimer = (fn: () => void, ms: number): (() => void) => {
    const timer = { at: this.now + ms, fn, live: true };
    this.#timers.push(timer);
    return () => {
      timer.live = false;
    };
  };

  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const due = this.#timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      due.live = false;
      this.now = due.at;
      due.fn();
    }
    this.now = end;
  }
}

function harness() {
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  const states: { state: BridgeState; rev: number; run: string }[] = [];
  const events: ReceivedSurfaceEventBody[] = [];
  const links: LinkState[] = [];
  let ids = 0;
  const connection = new BridgeConnection({
    url: URL,
    surface: SURFACE,
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    onState: (state, rev, run) => states.push({ state, rev, run }),
    onEvent: (event) => events.push(event),
    onLink: (link) => links.push(link),
    setTimer: clock.setTimer,
    newCommandId: () => `c${String(++ids)}`,
  });
  const socket = (i: number): FakeSocket => {
    const s = sockets[i];
    if (s === undefined) throw new Error(`no socket ${String(i)}`);
    return s;
  };
  /** Opens socket `i` and answers its hello with a state. */
  const greet = (i: number, run: string, rev: number, state: BridgeState = IDLE): FakeSocket => {
    const s = socket(i);
    s.open();
    s.receive({ type: "state", run, rev, state });
    return s;
  };
  return { connection, clock, sockets, socket, greet, states, events, links };
}

/** Settles a promise into an inspectable box without awaiting it forever. */
function track<T>(promise: Promise<T>): { value: T | undefined; settled: boolean } {
  const box: { value: T | undefined; settled: boolean } = { value: undefined, settled: false };
  void promise.then((value) => {
    box.value = value;
    box.settled = true;
  });
  return box;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("BridgeConnection handshake and state", () => {
  it("opens one socket to the url and says hello first", () => {
    const h = harness();
    h.connection.start();
    expect(h.sockets.map((s) => s.url)).toEqual([URL]);
    h.socket(0).open();
    expect(h.socket(0).sent).toEqual([{ type: "hello", protocol: 1, surface: SURFACE }]);
  });

  it("follows newer revisions, ignores older ones, and sends nothing for either", () => {
    const h = harness();
    h.connection.start();
    const s = h.greet(0, "r1", 3);
    s.receive({ type: "state", run: "r1", rev: 5, state: LIVE });
    s.receive({ type: "state", run: "r1", rev: 4, state: IDLE });
    expect(h.states).toEqual([
      { state: IDLE, rev: 3, run: "r1" },
      { state: LIVE, rev: 5, run: "r1" },
    ]);
    expect(s.sent).toHaveLength(1);
  });

  it("ignores a repeated revision", () => {
    const h = harness();
    h.connection.start();
    const s = h.greet(0, "r1", 3);
    s.receive({ type: "state", run: "r1", rev: 3, state: LIVE });
    expect(h.states).toHaveLength(1);
  });

  it("passes events through and ignores frames that are not JSON or not an envelope", () => {
    const h = harness();
    h.connection.start();
    const s = h.greet(0, "r1", 0);
    s.receive("not json");
    s.receive({ type: "nope" });
    s.receive({ type: "state", run: "r1", rev: 9, state: { ...IDLE, extra: true } });
    s.receive({ type: "event", event: { kind: "call.ended", by: "terminal" } });
    expect(h.events).toEqual([{ kind: "call.ended", by: "terminal" }]);
    expect(h.states).toHaveLength(1);
  });
});

describe("BridgeConnection and a call ended by an origin the page does not know", () => {
  // Bug: a `call.ended` naming an origin outside the page's contract failed the frame's parse, so
  // the page dropped it and showed no ended notice at all.
  it("regression: delivers an unknown origin as unrecognised instead of dropping the frame", () => {
    const h = harness();
    h.connection.start();
    const s = h.greet(0, "r1", 0);
    s.receive({ type: "event", event: { kind: "call.ended", by: "an-origin-from-a-newer-bridge" } });
    expect(h.events).toEqual([{ kind: "call.ended", by: "unrecognised" }]);
  });

  it("still drops an event that is wrong in any other way", () => {
    const h = harness();
    h.connection.start();
    const s = h.greet(0, "r1", 0);
    s.receive({ type: "event", event: { kind: "call.ended" } });
    s.receive({ type: "event", event: { kind: "call.ended", by: "terminal", extra: true } });
    s.receive({ type: "event", event: { kind: "not-an-event" } });
    expect(h.events).toEqual([]);
  });
});

describe("BridgeConnection commands", () => {
  it("holds a command sent while connecting until the first state, then sends it once", () => {
    const h = harness();
    h.connection.start();
    void h.connection.send("call.setMuted", { muted: true });
    h.socket(0).open();
    expect(h.socket(0).commands()).toEqual([]);
    h.socket(0).receive({ type: "state", run: "r1", rev: 1, state: LIVE });
    expect(h.socket(0).commands()).toEqual([{ type: "command", id: "c1", name: "call.setMuted", args: { muted: true } }]);
  });

  it("sends at once while open", () => {
    const h = harness();
    h.connection.start();
    const s = h.greet(0, "r1", 1);
    void h.connection.send("call.hangUp", {});
    expect(s.commands()).toEqual([{ type: "command", id: "c1", name: "call.hangUp", args: {} }]);
  });

  it("settles from its ack with the validated result", async () => {
    const h = harness();
    h.connection.start();
    const s = h.greet(0, "r1", 1);
    const outcome = h.connection.send("call.start", { bindingGeneration: null, sdpOffer: "v=0\r\n" });
    s.receive({ type: "ack", commandId: "c1", rev: 2, result: { sdpAnswer: "v=0 a" } });
    await expect(outcome).resolves.toEqual({ ok: true, rev: 2, result: { sdpAnswer: "v=0 a" } });
  });

  it("settles a command without a result from its ack", async () => {
    const h = harness();
    h.connection.start();
    const s = h.greet(0, "r1", 1);
    const outcome = h.connection.send("call.setMuted", { muted: false });
    s.receive({ type: "ack", commandId: "c1", rev: 7 });
    await expect(outcome).resolves.toEqual({ ok: true, rev: 7, result: undefined });
  });

  it("settles as failed when the ack's result does not match the command's result schema", async () => {
    const h = harness();
    h.connection.start();
    const s = h.greet(0, "r1", 1);
    const outcome = h.connection.send("page.focus", {});
    s.receive({ type: "ack", commandId: "c1", rev: 2, result: { focused: "yes" } });
    const settled = await outcome;
    expect(settled.ok).toBe(false);
    expect(settled).toMatchObject({ ok: false, reason: "failed" });
  });

  it("settles from a rejection with its reason and message", async () => {
    const h = harness();
    h.connection.start();
    const s = h.greet(0, "r1", 1);
    const outcome = h.connection.send("remoteLink.mint", {});
    s.receive({ type: "rejected", commandId: "c1", reason: "unavailable", message: "remote links are off" });
    await expect(outcome).resolves.toEqual({ ok: false, reason: "unavailable", message: "remote links are off" });
  });

  it("ignores an ack for a command it did not send", async () => {
    const h = harness();
    h.connection.start();
    const s = h.greet(0, "r1", 1);
    const outcome = track(h.connection.send("call.hangUp", {}));
    s.receive({ type: "ack", commandId: "other", rev: 2 });
    await flush();
    expect(outcome.settled).toBe(false);
  });
});

describe("BridgeConnection reconnects", () => {
  it("retries after 1, 2, 4, 8, then every 10 seconds", () => {
    const h = harness();
    expect(RECONNECT_DELAYS_MS).toEqual([1_000, 2_000, 4_000, 8_000, 10_000]);
    h.connection.start();
    h.socket(0).drop();
    for (const [i, delay] of [1_000, 2_000, 4_000, 8_000, 10_000, 10_000].entries()) {
      h.clock.advance(delay - 1);
      expect(h.sockets).toHaveLength(i + 1);
      h.clock.advance(1);
      expect(h.sockets).toHaveLength(i + 2);
      h.socket(i + 1).drop();
    }
  });

  it("starts the backoff over once a reconnect is greeted", () => {
    const h = harness();
    h.connection.start();
    h.socket(0).drop();
    h.clock.advance(1_000);
    h.socket(1).drop();
    h.clock.advance(2_000);
    h.greet(2, "r1", 1);
    h.socket(2).drop();
    h.clock.advance(1_000);
    expect(h.sockets).toHaveLength(4);
  });

  it("follows the first state after a reconnect even when its revision is lower (a new run starts at 0)", () => {
    const h = harness();
    h.connection.start();
    h.greet(0, "r1", 12);
    h.socket(0).drop();
    h.clock.advance(1_000);
    h.greet(1, "r2", 0);
    expect(h.states.map((s) => [s.run, s.rev])).toEqual([
      ["r1", 12],
      ["r2", 0],
    ]);
  });

  it("stops reconnecting and closes the socket on stop", () => {
    const h = harness();
    h.connection.start();
    h.greet(0, "r1", 1);
    h.connection.stop();
    expect(h.socket(0).closedWith).not.toBeNull();
    h.socket(0).drop();
    h.clock.advance(60_000);
    expect(h.sockets).toHaveLength(1);
  });
});

describe("BridgeConnection across a bridge restart (review focus 4)", () => {
  it("settles a pending call.start as bridge-restarted on a new run and never sends it to the new bridge", async () => {
    const h = harness();
    h.connection.start();
    h.greet(0, "r1", 1);
    const outcome = h.connection.send("call.start", { bindingGeneration: null, sdpOffer: "v=0\r\n" });
    expect(h.socket(0).commands()).toHaveLength(1);
    h.socket(0).drop();
    h.clock.advance(1_000);
    const s = h.greet(1, "r2", 0);
    const settled: CommandOutcome<"call.start"> = await outcome;
    expect(settled).toMatchObject({ ok: false, reason: "bridge-restarted" });
    expect(s.commands()).toEqual([]);
  });

  it("does not carry a command issued while disconnected over to a new run either", async () => {
    const h = harness();
    h.connection.start();
    h.greet(0, "r1", 1);
    h.socket(0).drop();
    const outcome = h.connection.send("call.start", { bindingGeneration: null, sdpOffer: "v=0\r\n" });
    h.clock.advance(1_000);
    const s = h.greet(1, "r2", 0);
    await expect(outcome).resolves.toMatchObject({ ok: false, reason: "bridge-restarted" });
    expect(s.commands()).toEqual([]);
  });

  it("marks a previously sent call start as a resume and a queued first start as fresh", () => {
    const h = harness();
    h.connection.start();
    const initial = h.greet(0, "r1", 1);
    const args = { bindingGeneration: null, sdpOffer: "v=0 offer" };
    void h.connection.send("call.start", args);
    expect(initial.commands()).toEqual([{ type: "command", id: "c1", name: "call.start", args }]);
    initial.drop();
    void h.connection.send("call.start", args);
    h.clock.advance(1_000);
    expect(h.greet(1, "r1", 2).commands()).toEqual([
      { type: "command", id: "c1", name: "call.start", args, resume: true },
      { type: "command", id: "c2", name: "call.start", args },
    ]);
  });

  it("resends a pending call.setMuted with its original id after a reconnect to the same run", async () => {
    const h = harness();
    h.connection.start();
    h.greet(0, "r1", 1);
    const outcome = h.connection.send("call.setMuted", { muted: true });
    h.socket(0).drop();
    h.clock.advance(1_000);
    const s = h.greet(1, "r1", 2);
    expect(s.commands()).toEqual([{ type: "command", id: "c1", name: "call.setMuted", args: { muted: true } }]);
    s.receive({ type: "ack", commandId: "c1", rev: 3 });
    await expect(outcome).resolves.toEqual({ ok: true, rev: 3, result: undefined });
  });

  it("does not resend a command already settled before the reconnect", () => {
    const h = harness();
    h.connection.start();
    const s0 = h.greet(0, "r1", 1);
    void h.connection.send("call.hangUp", {});
    s0.receive({ type: "ack", commandId: "c1", rev: 2 });
    s0.drop();
    h.clock.advance(1_000);
    expect(h.greet(1, "r1", 2).commands()).toEqual([]);
  });
});

describe("BridgeConnection link health", () => {
  it("reads connecting, then open on the first state, then lost when the socket closes", () => {
    const h = harness();
    h.connection.start();
    h.socket(0).open();
    expect(h.links).toEqual(["connecting"]);
    h.socket(0).receive({ type: "state", run: "r1", rev: 0, state: IDLE });
    expect(h.links).toEqual(["connecting", "open"]);
    h.socket(0).drop();
    expect(h.links).toEqual(["connecting", "open", "lost"]);
    h.clock.advance(1_000);
    h.greet(1, "r1", 0);
    expect(h.links).toEqual(["connecting", "open", "lost", "open"]);
  });

  it("reads lost after 2.5 heartbeat intervals without a frame, and open again on the next one", () => {
    const h = harness();
    h.connection.start();
    const s = h.greet(0, "r1", 0);
    s.receive({ type: "heartbeat", everyMs: 100 });
    h.clock.advance(249);
    expect(h.links.at(-1)).toBe("open");
    h.clock.advance(1);
    expect(h.links.at(-1)).toBe("lost");
    s.receive({ type: "heartbeat", everyMs: 100 });
    expect(h.links.at(-1)).toBe("open");
  });

  it("counts any frame as life, not only heartbeats", () => {
    const h = harness();
    h.connection.start();
    const s = h.greet(0, "r1", 0);
    s.receive({ type: "heartbeat", everyMs: 100 });
    h.clock.advance(200);
    s.receive({ type: "event", event: { kind: "log", level: "info", message: "x" } });
    h.clock.advance(200);
    expect(h.links.at(-1)).toBe("open");
  });

  it("assumes the bridge's default 15 s heartbeat until it hears one", () => {
    const h = harness();
    h.connection.start();
    h.greet(0, "r1", 0);
    h.clock.advance(37_499);
    expect(h.links.at(-1)).toBe("open");
    h.clock.advance(1);
    expect(h.links.at(-1)).toBe("lost");
  });
});
