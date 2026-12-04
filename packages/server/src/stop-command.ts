/**
 * `vox stop`: the one supported way to stop a running bridge, for the person at the terminal.
 *
 * It posts to the bridge's own `POST /api/bridge/stop` route and then waits, a bounded time, for
 * the private socket to refuse connections, so "stopped" means the bridge is gone. The bridge, not this
 * command, decides: it refuses while a call is not idle, because stopping would hang up someone's
 * live conversation, unless `--hang-up` says that is meant. Nothing here signals a process by pid
 * or port.
 *
 * Like `vox link` it is a human's command with no MCP twin: an agent may run it only with the
 * user's go-ahead.
 *
 * Exit status: 0 when the bridge stopped or none was running; 1 when it refused, cannot be stopped
 * this way, or is still listening after the wait; 2 for a usage error.
 *
 * @see ../../contracts/src/bridge-stop.ts
 */
import { connect } from "node:net";
import { parseArgs } from "node:util";
import { BRIDGE_STOP_PATH, stopBridgeResponseSchema, type StopBlockingPhase } from "@agtvox/contracts";
import { isConnectionFailure } from "./bridge-port.js";
import { DEFAULT_PORT } from "./config.js";
import { sandboxUnreachableMessage } from "./doctor-command.js";
import { socketFetch } from "./socket-http.js";
import { bridgeSocketPath } from "@agtvox/contracts";
import { homedir } from "node:os";

/** How long `vox stop` waits for the port to stop answering once the bridge agreed to exit. */
export const STOP_WAIT_MS = 5_000;

/** How long `vox stop` waits for the bridge's answer; a hang-up closes the live session first. */
// A shell notice can use twelve seconds before Live's fifteen-second close deadline begins.
const STOP_REQUEST_TIMEOUT_MS = 30_000;

/** How often the wait looks at the port. */
const POLL_MS = 50;

/** `vox stop --help`. */
export const STOP_HELP = `Usage:
  vox stop [--hang-up]

Asks the running bridge to exit, then waits up to a few seconds until its socket stops answering.
This is the supported way to stop the bridge; do not signal it by hand.

If a call is up, starting, ending or placed and waiting for its page, the bridge refuses and
nothing stops, since stopping would cut someone's conversation. Say so with --hang-up to end
the call (the page, the phone and the band see it end) and then stop. Only the person on the call
decides that; an agent asks them first.

Options:
  --hang-up         end a call that is not idle, then stop
  --help, -h        this help

Exit status: 0 when the bridge stopped, or none was running on the port; 1 when it refused
because of a call, cannot be stopped this way (an older bridge), could not be reached from inside
Claude Code's sandbox (it may well be running), or is still listening after the wait, with the
reason on stderr; 2 for a usage error.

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
    throw new StopUsageError(`stop: ${err instanceof Error ? err.message : String(err)}`);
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
  /** Whether the selected bridge's socket accepts connections. */
  readonly isListening?: (port: number) => Promise<boolean>;
  readonly waitMs?: number;
  /** The environment `vox stop` runs in; decides whether a refused connection may be the sandbox's doing. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function failure(message: string): StopOutcome {
  return { code: 1, stdout: "", stderr: `vox: ${message}\n` };
}

/** Whether the private socket for the bridge on `port` accepts connections. */
export function socketAccepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ path: bridgeSocketPath(homedir(), port) });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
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
  const isListening = deps.isListening ?? socketAccepts;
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
      return { code: 0, stdout: `Agent Vox is not running on port ${String(port)}; nothing to stop.\n`, stderr: "" };
    }
    if (err instanceof DOMException && err.name === "TimeoutError") return failure("Agent Vox did not answer in time");
    return failure(`Agent Vox request failed: ${err instanceof Error ? err.message : String(err)}`);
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
  const deadline = Date.now() + waitMs;
  while (await isListening(port)) {
    if (Date.now() >= deadline) {
      return failure(`Agent Vox agreed to stop but is still listening on port ${String(port)} after ${String(waitMs / 1000)} s`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return { code: 0, stdout: `Agent Vox stopped (port ${String(port)}).\n`, stderr: "" };
}
