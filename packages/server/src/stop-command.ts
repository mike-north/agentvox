/**
 * `vox stop`: the one supported way to stop a running bridge, for the person at the terminal.
 *
 * It posts to the bridge's own `POST /api/bridge/stop` route and then waits, a bounded time, for
 * the bridge process to exit, so "stopped" includes all its cleanup. The bridge, not this
 * command, decides: it refuses while a call is not idle, because stopping would hang up someone's
 * live conversation, unless `--hang-up` says that is meant. Nothing here signals a process by pid
 * or port.
 *
 * Like `vox link` it is a human's command with no MCP twin: an agent may run it only with the
 * user's go-ahead.
 *
 * Exit status: 0 when the bridge stopped or no bridge answered on the private socket.
 * Exit status 1 covers a refusal, a stop that cannot be verified, or a bridge still running
 * after the wait. A usage error exits 2.
 *
 * @see ../../contracts/src/bridge-stop.ts
 */
import { errorMessage } from "./util/error-message.js";
import { parseArgs } from "node:util";
import { BRIDGE_STOP_PATH, stopBridgeResponseSchema, type StopBlockingPhase, type StopUnconfirmedSpeech } from "@agtvox/contracts";
import { isConnectionFailure } from "./bridge-port.js";
import { sandboxUnreachableMessage } from "./doctor-command.js";
import { socketFetch } from "./socket-http.js";
import { BRIDGE_PROCESS_START_HEADER, isRunning as isProcessRunning } from "./util/process-liveness.js";

/** Allows up to 20 s for creation and 15 s to close a late voice session, with time for other cleanup. */
const STOP_WAIT_MS = 40_000;

/** Keep quick responses quiet and tell the user if the stop takes longer. */
const STOP_PROGRESS_MS = 250;

const STOP_PROGRESS = "Waiting for Agent Vox to finish cleanup and exit.\n";

/** How long `vox stop` waits for the bridge's answer; a hang-up closes the live session first. */
// Before Live's fifteen-second close deadline begins, a stop may wait up to twelve seconds for a
// shell call that is refusing speech to take it, then up to thirty for the closing notice.
export const STOP_REQUEST_TIMEOUT_MS = 75_000;

/** How often the wait checks the bridge process. */
const POLL_MS = 50;

/** `vox stop --help`. */
export const STOP_HELP = `Usage:
  vox stop [--hang-up]

Asks the running bridge to exit, then waits up to 40 seconds after it agrees.
With a shell agent's call up, the bridge first tells the caller what happened to their requests
and may wait up to thirty seconds for that to be spoken (up to twelve more if the call's
connection is briefly refusing speech); if it could not confirm the caller heard it, a note on
stderr says so.
This is the supported way to stop the bridge; do not signal it by hand.

If a call is up, starting, ending or placed and waiting for its page, the bridge refuses and
nothing stops, since stopping would cut someone's conversation. Say so with --hang-up to end
the call (the page, the phone and the band see it end) and then stop. Only the person on the call
decides that; an agent asks them first.

Options:
  --hang-up         end a call that is not idle, then stop
  --help, -h        this help

Exit status: 0 when the bridge stopped or no bridge answered on the private socket; 1 when it refused
because of a call, cannot be stopped this way (an older bridge), could not be reached from inside
Claude Code's sandbox (it may well be running), or is still running after the wait, with the
reason on stderr; 2 for a usage error.

Environment: VOX_PORT (default 7331)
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
  /** Whether the process that accepted the stop still exists. */
  readonly isRunning?: (pid: number, identity?: string) => boolean;
  readonly progress?: (message: string) => void;
  readonly waitMs?: number;
  /** The environment `vox stop` runs in; decides whether a refused connection may be the sandbox's doing. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function failure(message: string): StopOutcome {
  return { code: 1, stdout: "", stderr: `vox: ${message}\n` };
}

const PHASE_WORDS: Readonly<Record<StopBlockingPhase, string>> = {
  connecting: "starting",
  live: "up",
  ending: "ending",
  placed: "placed and waiting for its page",
};

/**
 * Asks the bridge on `port` to stop and turns what happens into what the person at the terminal
 * sees. Never rejects.
 */
export async function stopBridge(port: number, hangUp: boolean, deps: StopDeps = {}): Promise<StopOutcome> {
  const fetchImpl = deps.fetchImpl ?? socketFetch(port);
  const isRunning = deps.isRunning ?? isProcessRunning;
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
      return { code: 0, stdout: "No Agent Vox bridge answered on the private socket.\n", stderr: "" };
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
  if (response.status !== 200) return failure(`Agent Vox refused the request (HTTP ${String(response.status)})`);
  const { pid } = answer.data;
  if (pid === undefined) return failure("Agent Vox agreed to stop, but this older bridge did not provide a process ID to verify its exit");
  const deadline = performance.now() + waitMs;
  const identity = response.headers.get(BRIDGE_PROCESS_START_HEADER) ?? undefined;
  const progress = setTimeout(() => { deps.progress?.(STOP_PROGRESS); }, STOP_PROGRESS_MS).unref();
  try {
    while (isRunning(pid, identity)) {
      if (performance.now() >= deadline) {
        return failure(`Agent Vox agreed to stop but has not exited after ${String(waitMs / 1000)} s`);
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } finally {
    clearTimeout(progress);
  }
  const unheard = answer.data.unconfirmed === undefined ? "" : unconfirmedNote(answer.data.unconfirmed);
  return { code: 0, stdout: `Agent Vox stopped (port ${String(port)}).\n`, stderr: unheard };
}

/**
 * The warning for speech a shell call may have missed before the stop hung it up. The stop still
 * succeeded, so it is a note on stderr, not a failure.
 */
function unconfirmedNote({ notice, refusals }: StopUnconfirmedSpeech): string {
  const parts: string[] = [];
  if (notice) parts.push("the notice saying what happened to the call's requests");
  if (refusals > 0) parts.push(`${String(refusals)} spoken ${refusals === 1 ? "request's refusal" : "requests' refusals"}`);
  if (parts.length === 0) return "";
  return `vox: the caller may not have heard ${parts.join(" or ")} before the call was hung up.\n`;
}
