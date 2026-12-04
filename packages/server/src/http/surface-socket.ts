/**
 * The WebSocket surface transport at `/api/surface`: the surface contract's envelopes, one per
 * text frame, on a loopback WebSocket. The laptop page (and later `vox watch`) holds one such
 * connection for state, events and commands.
 *
 * What a connection goes through:
 *  - its first frame must be `hello` (closed `4002` otherwise, or when none arrives in time; `4001`
 *    for a protocol the bridge does not speak). The identity it names is kept for the
 *    connection's life; a later `hello` only asks for the state again;
 *  - after `hello` it gets the full `state`, and again after every change of the state store;
 *  - each `command` goes to the dispatcher as a `connection` transport, and its `ack` or
 *    `rejected` goes to this connection only, so a command's result (an SDP answer, a minted link)
 *    never reaches another surface. A call start's answer has one holder at a time, the
 *    connection it is written to: the first to send it, then any later connection of the same
 *    surface that replays the same command id, which takes the answer over. A holder that closes
 *    before the answer is written leaves it waiting {@link SETUP_RECONNECT_MS} for such a replay;
 *    after that the answer is abandoned, which cancels the setup and closes its voice session.
 *    The window is this transport's: an HTTP call start is abandoned as soon as its request closes.
 *    A connection whose answer a replay took over is not answered itself; a page replays only
 *    after its own socket closed;
 *  - `event`s go to every greeted connection;
 *  - a frame that is not JSON or not an envelope closes it `4003`, an oversized one `1009`
 *    (enforced by `ws` itself). Either way only that connection closes;
 *  - a heartbeat frame every `heartbeatMs` lets the surface judge the link's health, and a
 *    WebSocket ping with it lets the bridge drop a connection that missed two pongs.
 *
 * Field visibility keys on the surface's role (`surface-visibility.ts`). Resync needs nothing special: every `state` is complete, and a surface sends
 * `hello` again only on reconnect or a new `run`.
 *
 * Upgrades reach this module only through the router's Host and Origin guards.
 *
 * @see https://www.rfc-editor.org/rfc/rfc6455 (WebSocket; §7.4 close codes)
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Envelopes", "Transports")
 */
import {
  SOCKET_CLOSE,
  SURFACE_PROTOCOL,
  surfaceEnvelopeSchema,
  type BridgeFrame,
  type BridgeState,
  type StateEnvelope,
  type SurfaceEventBody,
  type SurfaceIdentity,
  type SurfaceRole,
} from "@agtvox/contracts";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { z } from "zod";
import { CommandResponse, type CommandAnswer, type CommandDispatcher } from "../bridge/commands.js";
import type { BridgeStateStore, StateChange } from "../bridge/state-store.js";
import type { EventSink } from "../observability/events.js";
import type { Router } from "./router.js";
import { visibleState } from "./surface-visibility.js";

/** Where surfaces open their WebSocket. The other surface routes live under this prefix. */
export const SURFACE_SOCKET_PATH = "/api/surface";

/** How often the bridge sends a heartbeat frame and a ping, by default. */
export const DEFAULT_SURFACE_HEARTBEAT_MS = 15_000;

/** How long a new connection has to say `hello`, by default. */
export const DEFAULT_HELLO_TIMEOUT_MS = 5_000;

/** The largest frame a surface may send, by default: far above any envelope, including an SDP offer. */
export const DEFAULT_SURFACE_MAX_PAYLOAD_BYTES = 262_144;

/**
 * How long a call start whose connection closed before its SDP answer was written waits for the
 * same surface to reconnect and replay it. A page that stays open through a network blip
 * reconnects and replays within a second or two, so it still gets its call; a page that is gone
 * leaves a setup (and possibly an opened, billed voice session) that is closed once this passes.
 * Zero abandons the answer as soon as its connection closes.
 *
 * The window starts when the bridge sees the connection close. A drop neither end notices (a
 * half-open socket) is seen only when two pongs are missed, about two heartbeats later, so a page
 * that replays after such a drop can still be refused.
 */
export const SETUP_RECONNECT_MS = 5_000;

/** How many heartbeats may pass without a pong before the connection is dropped. */
const MAX_MISSED_PONGS = 2;

/** How long a closing connection may take to finish its close handshake when the bridge stops. */
const SHUTDOWN_CLOSE_GRACE_MS = 1_000;

/** Standard close code for an endpoint going away (RFC 6455 §7.4.1). */
const CLOSE_GOING_AWAY = 1001;

/** Just enough of a `hello` to tell an unsupported protocol from a malformed frame. */
const anyHelloSchema = z.object({ type: z.literal("hello"), protocol: z.unknown() });

export interface SurfaceSocketDeps {
  readonly store: BridgeStateStore;
  readonly dispatch: CommandDispatcher["dispatch"];
  readonly emit?: EventSink;
  readonly heartbeatMs?: number;
  readonly helloTimeoutMs?: number;
  readonly maxPayloadBytes?: number;
  /** A surface id gained its first open connection. */
  readonly onSurfaceSeen?: (id: string) => void;
  /** A surface id lost its last open connection. */
  readonly onSurfaceGone?: (id: string) => void;
  /** {@link SETUP_RECONNECT_MS} when omitted. */
  readonly setupReconnectMs?: number;
}

/** A call start whose SDP answer has not been written to any connection yet. */
interface PendingStart {
  /** The dispatcher key: (surface id, command id). */
  readonly key: string;
  readonly response: CommandResponse;
  /** What this start's holder is sent: the dispatcher's answer to the send that created it. */
  readonly answer: Promise<CommandAnswer>;
  /** The connection the answer goes to; null while it waits for a reconnect. */
  holder: Connection | null;
  /** Abandons the answer if no connection takes it over in time. */
  reconnectTimer: ReturnType<typeof setTimeout> | null;
}

/** One surface's connection. */
interface Connection {
  readonly ws: WebSocket;
  /** Starts whose SDP answers still need to be written to this connection. */
  readonly starts: Set<PendingStart>;
  /** Whether this client can validate the call-drop state extension. */
  readonly dropSignal: boolean;
  /** Who it is, once it said `hello`; null until then. */
  surface: SurfaceIdentity | null;
  helloTimer: ReturnType<typeof setTimeout> | null;
  missedPongs: number;
}

export class SurfaceSocket {
  readonly #deps: SurfaceSocketDeps;
  readonly #heartbeatMs: number;
  readonly #wss: WebSocketServer;
  readonly #connections = new Set<Connection>();
  /** Open, greeted connections per surface id, so a second tab or a quick reconnect is not "gone". */
  readonly #surfaces = new Map<string, number>();
  readonly #heartbeat: ReturnType<typeof setInterval>;
  readonly #unsubscribe: () => void;
  /** Call starts whose answers are unwritten, by (surface id, command id). */
  readonly #pendingStarts = new Map<string, PendingStart>();

  constructor(deps: SurfaceSocketDeps) {
    this.#deps = deps;
    this.#heartbeatMs = deps.heartbeatMs ?? DEFAULT_SURFACE_HEARTBEAT_MS;
    this.#wss = new WebSocketServer({
      noServer: true,
      maxPayload: deps.maxPayloadBytes ?? DEFAULT_SURFACE_MAX_PAYLOAD_BYTES,
    });
    this.#unsubscribe = deps.store.subscribe((change) => {
      this.#broadcastState(change);
    });
    this.#heartbeat = setInterval(() => {
      this.#beat();
    }, this.#heartbeatMs);
    this.#heartbeat.unref();
  }

  /** Mounts the upgrade at {@link SURFACE_SOCKET_PATH} on `router`. */
  register(router: Router): void {
    router.onUpgrade(SURFACE_SOCKET_PATH, (req, socket, head) => {
      this.#wss.handleUpgrade(req, socket, head, (ws) => {
        this.#accept(ws, new URL(req.url ?? "/", "http://localhost").searchParams.get("callDrop") === "1");
      });
    });
  }

  /** Sends `event` to every greeted connection. */
  broadcastEvent(event: SurfaceEventBody): void {
    for (const conn of this.#connections) {
      if (conn.surface !== null) this.#send(conn, { type: "event", event });
    }
  }

  /** Whether a surface with this id holds at least one greeted connection. */
  hasSurface(id: string): boolean {
    return (this.#surfaces.get(id) ?? 0) > 0;
  }

  /** Closes every connection (going away) and stops the heartbeat; used when the bridge stops. */
  close(): void {
    clearInterval(this.#heartbeat);
    this.#unsubscribe();
    for (const start of [...this.#pendingStarts.values()]) this.#abandon(start);
    for (const conn of this.#connections) {
      conn.ws.close(CLOSE_GOING_AWAY, "bridge stopping");
      setTimeout(() => {
        conn.ws.terminate();
      }, SHUTDOWN_CLOSE_GRACE_MS).unref();
    }
    this.#wss.close();
  }

  #accept(ws: WebSocket, dropSignal: boolean): void {
    const conn: Connection = { ws, starts: new Set(), dropSignal, surface: null, helloTimer: null, missedPongs: 0 };
    this.#connections.add(conn);
    conn.helloTimer = setTimeout(() => {
      this.#closeConnection(conn, SOCKET_CLOSE.noHello, "no hello in time");
    }, this.#deps.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS);
    conn.helloTimer.unref();
    ws.on("message", (data, isBinary) => {
      this.#onFrame(conn, data, isBinary);
    });
    ws.on("pong", () => {
      conn.missedPongs = 0;
    });
    // `ws` closes the connection itself after an error (1009 for an oversized frame); the error
    // only needs a listener so it is not thrown.
    ws.on("error", () => undefined);
    ws.on("close", (code) => {
      this.#onClose(conn, code);
    });
  }

  #onFrame(conn: Connection, data: RawData, isBinary: boolean): void {
    if (isBinary) {
      this.#closeConnection(conn, SOCKET_CLOSE.invalidFrame, "frames are JSON text");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText(data));
    } catch {
      this.#closeConnection(conn, SOCKET_CLOSE.invalidFrame, "frame is not JSON");
      return;
    }
    const hello = anyHelloSchema.safeParse(parsed);
    if (hello.success && hello.data.protocol !== SURFACE_PROTOCOL) {
      this.#closeConnection(conn, SOCKET_CLOSE.protocol, `protocol ${String(SURFACE_PROTOCOL)} only`);
      return;
    }
    const envelope = surfaceEnvelopeSchema.safeParse(parsed);
    if (!envelope.success) {
      this.#closeConnection(conn, SOCKET_CLOSE.invalidFrame, "frame is not a surface envelope");
      return;
    }
    const surface = conn.surface;
    if (envelope.data.type === "hello") {
      if (surface === null) this.#greet(conn, envelope.data.surface);
      else this.#sendState(conn, surface.role, this.#deps.store);
      return;
    }
    if (surface === null) {
      this.#closeConnection(conn, SOCKET_CLOSE.noHello, "hello must come first");
      return;
    }
    const { id, name, args } = envelope.data;
    if (name !== "call.start") {
      void this.#deps.dispatch(surface, { id, name, args }, "connection").then((answer) => {
        this.#send(conn, answer);
      });
      return;
    }
    // Same key as the dispatcher's, so a replay here is a repeat there.
    const key = JSON.stringify([surface.id, id]);
    const pending = this.#pendingStarts.get(key);
    if (pending !== undefined) {
      // The page re-sends only on a new connection; the original send's answer covers a repeat here.
      if (pending.holder !== conn) this.#hold(pending, conn);
      return;
    }
    const response = new CommandResponse();
    // A repeat of a start whose answer was already written or abandoned gets the dispatcher's
    // recorded outcome and leaves this response unused.
    const answer = this.#deps.dispatch(surface, { id, name, args }, "connection", response);
    const start: PendingStart = { key, response, answer, holder: null, reconnectTimer: null };
    this.#pendingStarts.set(key, start);
    // The bridge voids an answer whose session closed first. It leaves the pending starts at
    // once, so a replay gets the dispatcher's refusal, never the closed session's SDP; a
    // connection still holding it is still written to, and its page learns the call ended
    // from the next state.
    response.signal.addEventListener("abort", () => {
      if (start.holder === null) this.#settle(start);
      else if (this.#pendingStarts.get(key) === start) this.#pendingStarts.delete(key);
    }, { once: true });
    this.#hold(start, conn);
  }

  /** Makes `conn` the connection `start`'s answer is written to, and writes it once known. */
  #hold(start: PendingStart, conn: Connection): void {
    start.holder?.starts.delete(start);
    if (start.reconnectTimer !== null) clearTimeout(start.reconnectTimer);
    start.reconnectTimer = null;
    start.holder = conn;
    conn.starts.add(start);
    void start.answer.then((answer) => {
      if (start.holder !== conn || conn.ws.readyState !== conn.ws.OPEN) return;
      conn.ws.send(JSON.stringify(answer), { binary: false }, (error) => {
        if (!error) {
          this.#settle(start);
          start.response.finish();
        } else if (start.holder === conn) {
          this.#release(start);
        }
      });
    });
  }

  /** `start`'s holder can no longer receive its answer: wait for the surface to replay it. */
  #release(start: PendingStart): void {
    start.holder?.starts.delete(start);
    start.holder = null;
    // A voided answer names a closed session: a replay gets the dispatcher's refusal instead.
    if (start.response.signal.aborted) {
      this.#settle(start);
      return;
    }
    const waitMs = this.#deps.setupReconnectMs ?? SETUP_RECONNECT_MS;
    if (waitMs <= 0) {
      this.#abandon(start);
      return;
    }
    start.reconnectTimer = setTimeout(() => { this.#abandon(start); }, waitMs);
    start.reconnectTimer.unref();
  }

  #abandon(start: PendingStart): void {
    this.#settle(start);
    start.response.abort();
  }

  /** `start` no longer needs a holder. */
  #settle(start: PendingStart): void {
    if (start.reconnectTimer !== null) clearTimeout(start.reconnectTimer);
    start.reconnectTimer = null;
    start.holder?.starts.delete(start);
    start.holder = null;
    if (this.#pendingStarts.get(start.key) === start) this.#pendingStarts.delete(start.key);
  }

  #greet(conn: Connection, surface: SurfaceIdentity): void {
    if (conn.helloTimer !== null) clearTimeout(conn.helloTimer);
    conn.helloTimer = null;
    conn.surface = surface;
    const open = this.#surfaces.get(surface.id) ?? 0;
    this.#surfaces.set(surface.id, open + 1);
    this.#deps.emit?.({
      level: "info",
      src: "surface",
      kind: "surface.connected",
      msg: `${surface.role} ${surface.host} connected`,
      ids: { surface: surface.id },
      data: { host: surface.host, role: surface.role },
    });
    if (open === 0) this.#deps.onSurfaceSeen?.(surface.id);
    this.#sendState(conn, surface.role, this.#deps.store);
  }

  #onClose(conn: Connection, code: number): void {
    if (conn.helloTimer !== null) clearTimeout(conn.helloTimer);
    this.#connections.delete(conn);
    const surface = conn.surface;
    if (surface === null) return;
    this.#deps.emit?.({
      level: "info",
      src: "surface",
      kind: "surface.closed",
      msg: `${surface.role} ${surface.host} disconnected (${String(code)})`,
      ids: { surface: surface.id },
      data: { code },
    });
    for (const start of [...conn.starts]) this.#release(start);
    const open = (this.#surfaces.get(surface.id) ?? 1) - 1;
    if (open > 0) {
      this.#surfaces.set(surface.id, open);
      return;
    }
    this.#surfaces.delete(surface.id);
    this.#deps.onSurfaceGone?.(surface.id);
  }

  #broadcastState(change: StateChange): void {
    for (const conn of this.#connections) {
      if (conn.surface !== null) this.#sendState(conn, conn.surface.role, change);
    }
  }

  #sendState(conn: Connection, role: SurfaceRole, change: { run: string; rev: number; state: BridgeState }): void {
    const envelope: StateEnvelope = { type: "state", run: change.run, rev: change.rev, state: visibleState(change.state, role, { callDrop: conn.dropSignal }) };
    this.#send(conn, envelope);
  }

  #beat(): void {
    for (const conn of this.#connections) {
      if (conn.missedPongs >= MAX_MISSED_PONGS) {
        conn.ws.terminate();
        continue;
      }
      conn.missedPongs += 1;
      conn.ws.ping();
      if (conn.surface !== null) this.#send(conn, { type: "heartbeat", everyMs: this.#heartbeatMs });
    }
  }

  #send(conn: Connection, frame: BridgeFrame): void {
    if (conn.ws.readyState !== conn.ws.OPEN) return;
    conn.ws.send(JSON.stringify(frame));
  }

  #closeConnection(conn: Connection, code: number, reason: string): void {
    conn.ws.close(code, reason);
  }
}

/** A text frame's payload as a string, however `ws` delivered it. */
function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}
