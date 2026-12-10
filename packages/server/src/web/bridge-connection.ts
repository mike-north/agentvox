/**
 * The page's connection to the bridge: one WebSocket that carries the surface contract (a `hello`,
 * then the bridge's full `state` after it and after every change, `ack` or `rejected` for each
 * command, and `event`s). DOM-free, with the socket and timers injected, so its rules are unit
 * tested and the page only wires callbacks to it.
 *
 * It follows confirmed state: the first `state` after each `hello` always counts, and after that
 * only a newer `rev` does (an older one is a straggler; a gap needs nothing, since every `state`
 * is complete). A `state` from a different `run` means the bridge restarted.
 *
 * Commands are held until the connection is usable (its first `state`), then sent; each settles
 * once, from its `ack` (with the result validated against the command's contract) or its
 * `rejected`. After a reconnect to the same run, commands still unanswered are resent with their
 * original ids, which the bridge treats as the same command. A bridge restart is different: the
 * new bridge knows nothing of what the page asked the old one, so every command issued under the
 * old run settles as `bridge-restarted` and is never sent to the new bridge. That is what keeps a
 * call's SDP offer from opening a call on a bridge that never set it up. It never touches the
 * microphone; what a restart means for the call is the page's decision (`page-session.ts`).
 *
 * The link reads `connecting` until the first `state`, `open` while frames keep arriving, and
 * `lost` when the socket closes or nothing (heartbeats included) has arrived for 2.5 heartbeat
 * intervals. A closed socket is reopened after 1, 2, 4 and 8 s, then every 10 s, until `stop()`.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 14; review focus 4)
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Envelopes")
 */
import {
  SURFACE_PROTOCOL,
  receivedBridgeFrameSchema,
  commandResultSchemas,
  type BridgeState,
  type CommandArgs,
  type CommandName,
  type CommandResult,
  type RejectReason,
  type SurfaceEnvelope,
  type ReceivedSurfaceEventBody,
  type SurfaceIdentity,
} from "@agtvox/contracts";

/** The part of the browser's `WebSocket` the connection uses. */
export interface SocketLike {
  send(data: string): void;
  close(code?: number): void;
  /** 1 is OPEN, as on `WebSocket`. */
  readonly readyState: number;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
}

/**
 * How a command ended: applied (the state at `rev` reflects it, and `result` is what state cannot
 * say), refused by the bridge, or dropped because the bridge it was meant for restarted.
 */
export type CommandOutcome<N extends CommandName> =
  | { readonly ok: true; readonly rev: number; readonly result: CommandResult<N> }
  | { readonly ok: false; readonly reason: RejectReason | "bridge-restarted"; readonly message: string };

/** How the page's link to the bridge reads; see the module comment. */
export type LinkState = "connecting" | "open" | "lost";

/** Delays before each reconnect attempt; the last repeats. */
export const RECONNECT_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 10_000];

/** The bridge's heartbeat interval until it states its own. */
const DEFAULT_HEARTBEAT_MS = 15_000;
/** How many heartbeat intervals may pass without a frame before the link reads lost. */
const STALE_BEATS = 2.5;
/** `WebSocket.OPEN`. */
const OPEN = 1;
/** The close code for a page that is done with the bridge. */
const NORMAL_CLOSURE = 1000;

export interface BridgeConnectionOptions {
  /** The bridge's surface socket, e.g. `ws://127.0.0.1:7331/api/surface`. */
  readonly url: string;
  readonly surface: SurfaceIdentity;
  readonly createSocket: (url: string) => SocketLike;
  /** A confirmed state to render: the first after each `hello`, then each newer revision. */
  readonly onState: (state: BridgeState, rev: number, run: string) => void;
  readonly onEvent: (event: ReceivedSurfaceEventBody) => void;
  /** The link changed; called only on a change. */
  readonly onLink: (link: LinkState) => void;
  /** Runs `fn` after `ms`; returns a cancel. Defaults to `setTimeout`. */
  readonly setTimer?: (fn: () => void, ms: number) => () => void;
  /** A fresh command id. Defaults to `crypto.randomUUID`. */
  readonly newCommandId?: () => string;
}

/** A command sent or waiting to be, until it settles. */
interface PendingCommand {
  readonly name: CommandName;
  readonly args: unknown;
  /** The bridge run it was issued under (the last one known); null if none was known yet. */
  run: string | null;
  sent?: true;
  readonly acked: (rev: number, result: unknown) => void;
  readonly failed: (reason: RejectReason | "bridge-restarted", message: string) => void;
}

function defaultSetTimer(fn: () => void, ms: number): () => void {
  const handle = setTimeout(fn, ms);
  return () => {
    clearTimeout(handle);
  };
}

/** One page's connection to the bridge; see the module comment. */
export class BridgeConnection {
  readonly #opts: BridgeConnectionOptions;
  readonly #setTimer: (fn: () => void, ms: number) => () => void;
  readonly #newCommandId: () => string;
  /** Unsettled commands by id, in the order they were issued. */
  readonly #pending = new Map<string, PendingCommand>();
  #socket: SocketLike | null = null;
  /** Whether the current socket's `hello` has been answered with a state. */
  #greeted = false;
  #run: string | null = null;
  #rev = -1;
  #link: LinkState | null = null;
  #attempt = 0;
  #heartbeatMs = DEFAULT_HEARTBEAT_MS;
  #started = false;
  #stopped = false;
  #cancelReconnect: (() => void) | null = null;
  #cancelStale: (() => void) | null = null;

  constructor(opts: BridgeConnectionOptions) {
    this.#opts = opts;
    this.#setTimer = opts.setTimer ?? defaultSetTimer;
    this.#newCommandId = opts.newCommandId ?? (() => crypto.randomUUID());
  }

  /** Opens the connection; it reconnects on its own until {@link stop}. */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#setLink("connecting");
    this.#connect();
  }

  /** Closes the connection for good. Commands still pending never settle. */
  stop(): void {
    this.#stopped = true;
    this.#cancelReconnect?.();
    this.#cancelStale?.();
    const socket = this.#socket;
    this.#socket = null;
    if (socket !== null) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.close(NORMAL_CLOSURE);
    }
  }

  /** Whether a command can leave immediately on the current connection. */
  get canSend(): boolean {
    return this.#greeted && this.#link === "open" && this.#socket?.readyState === OPEN;
  }

  /** Sends a command once the connection is usable and resolves with how it ended. */
  send<N extends CommandName>(name: N, args: CommandArgs<N>): Promise<CommandOutcome<N>> {
    return new Promise((resolve) => {
      const id = this.#newCommandId();
      this.#pending.set(id, {
        name,
        args,
        run: this.#run,
        acked: (rev, result) => {
          // The schema keyed by `name`, so what it accepts is that command's result.
          const schema: { safeParse(value: unknown): { success: boolean; data?: unknown } } = commandResultSchemas[name];
          const parsed = schema.safeParse(result);
          resolve(
            parsed.success
              ? { ok: true, rev, result: parsed.data as CommandResult<N> }
              : { ok: false, reason: "failed", message: `Agent Vox's answer to ${name} didn't match what this page expects. Reload the page.` },
          );
        },
        failed: (reason, message) => {
          resolve({ ok: false, reason, message });
        },
      });
      if (this.#greeted) this.#write(id);
    });
  }

  #connect(): void {
    const socket = this.#opts.createSocket(this.#opts.url);
    this.#socket = socket;
    this.#greeted = false;
    socket.onopen = () => {
      const hello: SurfaceEnvelope = { type: "hello", protocol: SURFACE_PROTOCOL, surface: this.#opts.surface };
      socket.send(JSON.stringify(hello));
    };
    socket.onmessage = (ev) => {
      this.#onFrame(ev.data);
    };
    socket.onclose = () => {
      if (socket === this.#socket) this.#onClose();
    };
  }

  #onClose(): void {
    this.#socket = null;
    this.#greeted = false;
    this.#cancelStale?.();
    this.#cancelStale = null;
    if (this.#stopped) return;
    this.#setLink("lost");
    const delay = RECONNECT_DELAYS_MS[Math.min(this.#attempt, RECONNECT_DELAYS_MS.length - 1)] ?? 10_000;
    this.#attempt += 1;
    this.#cancelReconnect = this.#setTimer(() => {
      this.#cancelReconnect = null;
      if (!this.#stopped) this.#connect();
    }, delay);
  }

  #onFrame(data: unknown): void {
    if (typeof data !== "string") return;
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return;
    }
    const parsed = receivedBridgeFrameSchema.safeParse(raw);
    if (!parsed.success) return;
    const frame = parsed.data;
    if (frame.type === "heartbeat") this.#heartbeatMs = frame.everyMs;
    this.#alive();
    switch (frame.type) {
      case "heartbeat":
        break;
      case "state":
        this.#onState(frame.run, frame.rev, frame.state);
        break;
      case "ack":
        this.#take(frame.commandId)?.acked(frame.rev, frame.result);
        break;
      case "rejected":
        this.#take(frame.commandId)?.failed(frame.reason, frame.message);
        break;
      case "event":
        this.#opts.onEvent(frame.event);
        break;
    }
  }

  #onState(run: string, rev: number, state: BridgeState): void {
    const first = !this.#greeted;
    const newRun = this.#run !== null && run !== this.#run;
    if (!first && !newRun && rev <= this.#rev) return;
    if (newRun) this.#dropCommandsNotFor(run);
    this.#run = run;
    this.#rev = rev;
    if (first) {
      this.#greeted = true;
      this.#attempt = 0;
      this.#setLink("open");
    }
    this.#opts.onState(state, rev, run);
    if (first) for (const id of [...this.#pending.keys()]) this.#write(id);
  }

  /** Settles every command issued under a run other than `run`; none is sent to the new bridge. */
  #dropCommandsNotFor(run: string): void {
    for (const [id, command] of [...this.#pending]) {
      if (command.run === null || command.run === run) continue;
      this.#pending.delete(id);
      command.failed("bridge-restarted", "Agent Vox restarted on your laptop before it answered.");
    }
  }

  /** Sends pending command `id` on the open socket, tagging it with the run it goes to. */
  #write(id: string): void {
    const command = this.#pending.get(id);
    const socket = this.#socket;
    if (command === undefined || socket?.readyState !== OPEN) return;
    command.run = this.#run;
    const envelope: SurfaceEnvelope = {
      type: "command", id, name: command.name, args: command.args,
      ...(command.name === "call.start" && command.sent === true ? { resume: true } : {}),
    };
    socket.send(JSON.stringify(envelope));
    command.sent = true;
  }

  #take(commandId: string): PendingCommand | undefined {
    const command = this.#pending.get(commandId);
    this.#pending.delete(commandId);
    return command;
  }

  /** A frame arrived: restart the staleness wait, and read open again if the link had gone stale. */
  #alive(): void {
    this.#cancelStale?.();
    this.#cancelStale = this.#setTimer(() => {
      this.#cancelStale = null;
      this.#setLink("lost");
    }, this.#heartbeatMs * STALE_BEATS);
    if (this.#greeted) this.#setLink("open");
  }

  #setLink(link: LinkState): void {
    if (link === this.#link) return;
    this.#link = link;
    this.#opts.onLink(link);
  }
}
