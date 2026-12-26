/**
 * `vox stop`: the one supported way to stop a running bridge, for the person at the terminal.
 *
 * It posts to the bridge's own `POST /api/bridge/stop` route and then waits, a bounded time, for
 * the private socket to be definitely absent or refusing connections and, when the bridge named
 * its process, for that process to exit, so "stopped" means the bridge is gone and its cleanup
 * finished. An unreachable socket before that acknowledgment, or an inconclusive follow-up
 * probe, is an error because an older TCP-only bridge may still be running. The bridge, not this
 * command, decides: it refuses while a call is not idle, because stopping would hang up someone's
 * live conversation, unless `--hang-up` says that is meant. Nothing here signals a process by pid
 * or port (the pid is only checked for liveness), and it never falls back to TCP.
 *
 * Like `vox link` it is a human's command with no MCP twin: an agent may run it only with the
 * user's go-ahead. The one other caller is `ready` (`ready-command.ts`), which uses
 * {@link stopBridge} without a hang-up to replace a bridge older than itself, so the same refusal
 * keeps any call that is not idle up.
 *
 * Exit status: 0 when the bridge confirmed a stop; 1 when the command cannot reach or confirm the
 * bridge, it refused, cannot be stopped this way, or is still running after the wait; 2 for a
 * usage error.
 *
 * @see ../../contracts/src/bridge-stop.ts
 */
import { errorMessage } from "./util/error-message.js";
import { connect } from "node:net";
import { parseArgs } from "node:util";
import { BRIDGE_STOP_PATH, stopBridgeResponseSchema, type StopBlockingPhase, type StopUnconfirmedSpeech } from "@agtvox/contracts";
import { isConnectionFailure } from "./bridge-port.js";
import { DEFAULT_PORT } from "./config.js";
import { sandboxUnreachableMessage } from "./doctor-command.js";
import { socketFetch } from "./socket-http.js";
import { bridgeSocketPath } from "@agtvox/contracts";
import { homedir } from "node:os";
import { BRIDGE_PROCESS_START_HEADER, isRunning as isProcessRunning } from "./util/process-liveness.js";

/** How long `vox stop` waits for the port to stop answering once the bridge agreed to exit. */
export const STOP_WAIT_MS = 40_000;

/** How long `vox stop` waits for the bridge's answer; a hang-up closes the live session first. */
// A stop may wait up to thirty seconds in all for a shell call to take and say its closing notice
// before Live's fifteen-second close deadline begins.
export const STOP_REQUEST_TIMEOUT_MS = 60_000;

/** How often the wait looks at the port. */
const POLL_MS = 50;

/** `vox stop --help`. */
export const STOP_HELP = `Usage:
  vox stop [--hang-up]

Asks the running bridge to exit, then waits up to a few seconds until its socket stops answering.
With a shell agent's call up, the bridge first speaks any reply still waiting for the call, tells
the caller what happened to their requests, and may wait up to thirty seconds for that to be
spoken; if it could not confirm the caller heard it all, a note on stderr says so.
This is the supported way to stop the bridge; do not signal it by hand.

If a call is up, starting, ending or placed and waiting for its page, the bridge refuses and
nothing stops, since stopping would cut someone's conversation. Say so with --hang-up to end
the call (the page, the phone and the band see it end) and then stop. Only the person on the call
decides that; an agent asks them first.

Options:
  --hang-up         end a call that is not idle, then stop
  --help, -h        this help

Exit status: 0 when the bridge confirmed it stopped; 1 when it refused because of a call, no
reachable private bridge could acknowledge the stop, the socket could not be checked conclusively,
the bridge cannot be stopped this way (an older bridge), or it is still listening after the wait,
with the reason on stderr; 2 for a usage error.

Environment: VOX_PORT (default ${String(DEFAULT_PORT)})
`;

/** A mistake in how `vox stop` was called; exits 2 with the usage. */
export class StopUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StopUsageError";
  }
}

/** What `vox stop`'s arguments ask for. */
export type StopRequest = { readonly help: true } | { readonly help: false; readonly hangUp: boolean };

/** Reads `vox stop`'s arguments. */
export function parseStopArgs(argv: readonly string[]): StopRequest {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: { "hang-up": { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      const option = /'([^']+)'/.exec((err as Error).message)?.[1] ?? "";
      throw new StopUsageError(`stop: unknown option ${option}`);
    }
    throw new StopUsageError(`stop: ${errorMessage(err)}`);
  }
  if (parsed.values.help === true) return { help: true };
  if (parsed.positionals.length > 0) throw new StopUsageError(`stop: unexpected argument: ${parsed.positionals.join(" ")}`);
  return { help: false, hangUp: parsed.values["hang-up"] === true };
}

/** What `vox stop` ends with: the text for each stream and the exit status. */
export interface StopOutcome {
  readonly code: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
}

/** Seams a test replaces; the real network when omitted. */
export interface StopDeps {
  readonly fetchImpl?: typeof fetch;
  /** Whether the selected bridge's socket accepts connections; rejects when the probe cannot tell. */
  readonly isListening?: (port: number) => Promise<boolean>;
  /** Whether the process that accepted the stop still exists. */
  readonly isRunning?: (pid: number, identity?: string) => boolean;
  readonly waitMs?: number;
  /** The environment `vox stop` runs in; decides whether a refused connection may be the sandbox's doing. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function failure(message: string): StopOutcome {
  return { code: 1, stdout: "", stderr: `vox: ${message}\n` };
}

/**
 * Whether the private socket accepts connections. A timeout or an inconclusive error rejects.
 * A reset counts as still accepting: a listener took the connection and then dropped it, as a
 * bridge does while it closes, so the caller should look again rather than give up.
 */
export function socketAccepts(port: number, timeoutMs = STOP_WAIT_MS): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = connect({ path: bridgeSocketPath(homedir(), port) });
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(Object.assign(new Error("Private socket probe timed out"), { code: "ETIMEDOUT" }));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timeout);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timeout);
      socket.destroy();
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") resolve(false);
      else if (err.code === "ECONNRESET") resolve(true);
      else reject(err);
    });
  });
}

/** The operating-system code beneath either a fetch wrapper or a direct socket failure. */
function socketErrorCode(err: unknown): string | undefined {
  const cause = err instanceof Error && err.cause !== undefined ? err.cause : err;
  if (typeof cause !== "object" || cause === null || !("code" in cause)) return undefined;
  return typeof cause.code === "string" ? cause.code : undefined;
}

/** A parenthesized system code when one is available, for concise terminal diagnostics. */
function shownSocketErrorCode(err: unknown): string {
  const code = socketErrorCode(err);
  return code === undefined ? "" : ` (${code})`;
}

const PHASE_WORDS: Readonly<Record<StopBlockingPhase, string>> = {
  connecting: "starting",
  live: "up",
  "awaiting-rejoin": "waiting for the phone to reconnect",
  ending: "ending",
  placed: "placed and waiting for its page",
};

/**
 * Asks the bridge on `port` to stop and turns what happens into what the person at the terminal
 * sees. Never rejects.
 */
export async function stopBridge(port: number, hangUp: boolean, deps: StopDeps = {}): Promise<StopOutcome> {
  const fetchImpl = deps.fetchImpl ?? socketFetch(port);
  const waitMs = deps.waitMs ?? STOP_WAIT_MS;
  const env = deps.env ?? process.env;
  let response: Response;
  try {
    response = await fetchImpl(`http://127.0.0.1:${String(port)}${BRIDGE_STOP_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(hangUp ? { hangUp: true } : {}),
      signal: AbortSignal.timeout(STOP_REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    if (isConnectionFailure(err)) {
      // Inside Claude Code's sandbox a refused socket connection says nothing about the bridge,
      // so "not running" would be a guess that could be false while a call is up.
      if (env["SANDBOX_RUNTIME"] === "1") {
        return failure(`${sandboxUnreachableMessage(port)} Run vox stop from your own terminal.`);
      }
      const code = socketErrorCode(err);
      if (code === "ENOENT" || code === "ECONNREFUSED") {
        return failure(`no reachable Agent Vox private bridge on port ${String(port)}; an older TCP-only bridge may still be running.`);
      }
      return failure(
        `Agent Vox's private socket on port ${String(port)} could not be reached${shownSocketErrorCode(err)}; it may still be running.`,
      );
    }
    if (err instanceof DOMException && err.name === "TimeoutError") return failure("Agent Vox did not answer in time");
    return failure(`Agent Vox request failed: ${errorMessage(err)}`);
  }
  if (response.status === 404) {
    return failure(
      `the Agent Vox on port ${String(port)} is older than this vox and cannot be stopped this way. Stop it where it was started (Ctrl-C). Or, only once vox doctor shows no call (an older bridge cannot refuse one, and this ends any call that is up), run: kill $(lsof -ti tcp:${String(port)} -sTCP:LISTEN)`,
    );
  }
  const answer = stopBridgeResponseSchema.safeParse(await response.json().catch(() => null));
  if (!answer.success) {
    return failure(`Agent Vox refused the request (HTTP ${String(response.status)})`);
  }
  if (!answer.data.ok) {
    const { phase, session } = answer.data;
    const where = session === null ? "" : ` in ${session}`;
    return failure(
      `a call is ${PHASE_WORDS[phase]}${where}, so Agent Vox was not stopped. If the person on the call agrees to end it, run vox stop --hang-up.`,
    );
  }
  const deadline = performance.now() + waitMs;
  const isListening = deps.isListening ?? (() => socketAccepts(port, Math.max(0, deadline - performance.now())));
  for (;;) {
    let listening: boolean;
    try {
      listening = await isListening(port);
    } catch (err) {
      return failure(
        `Agent Vox agreed to stop, but its private socket could not be checked${shownSocketErrorCode(err)}; it may still be running.`,
      );
    }
    if (!listening) break;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      return failure(`Agent Vox agreed to stop but is still listening on port ${String(port)} after ${String(waitMs / 1000)} s`);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, remaining)));
  }
  // The socket closes before the bridge has finished its cleanup, so a bridge that names its
  // process is also waited for until that process is gone.
  const { pid } = answer.data;
  if (pid !== undefined) {
    const isRunning = deps.isRunning ?? isProcessRunning;
    const identity = response.headers.get(BRIDGE_PROCESS_START_HEADER) ?? undefined;
    while (isRunning(pid, identity)) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return failure(`Agent Vox agreed to stop but has not exited after ${String(waitMs / 1000)} s`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, remaining)));
    }
  }
  const unheard = answer.data.unconfirmed === undefined ? "" : unconfirmedNote(answer.data.unconfirmed);
  return { code: 0, stdout: `Agent Vox stopped (port ${String(port)}).\n`, stderr: unheard };
}

/**
 * The warning for speech a shell call may have missed before the stop hung it up. The stop still
 * succeeded, so it is a note on stderr, not a failure.
 */
function unconfirmedNote({ notice, refusals, replies = 0 }: StopUnconfirmedSpeech): string {
  const parts: string[] = [];
  if (replies > 0) parts.push(`${String(replies)} ${replies === 1 ? "reply" : "replies"}`);
  if (notice) parts.push("the notice saying what happened to the call's requests");
  if (refusals > 0) parts.push(`${String(refusals)} spoken ${refusals === 1 ? "request's refusal" : "requests' refusals"}`);
  if (parts.length === 0) return "";
  const last = parts.pop() ?? "";
  const missed = parts.length === 0 ? last : `${parts.join(", ")} or ${last}`;
  return `vox: the caller may not have heard ${missed} before the call was hung up.\n`;
}
