/**
 * `ready`: gets a voice call ready for the asking agent's own session, so the person only has to
 * press Call. It is one of the agent's capabilities, so it exists on both agent surfaces: `vox
 * ready` prints the result and the MCP `ready` tool returns it. Both call {@link readyCall}, so
 * there is one client, one set of words and one way the page is brought up.
 *
 * It exists for sessions whose person cannot press the band's Call or type `/agentvox:vox`, such as
 * a Claude project thread, which hands the person's words to the session as plain text. The person
 * asks the agent for a call; the agent runs `ready`; the bridge binds an idle bridge to the agent's
 * session and the companion page comes up showing Call. Nothing is spent until the person presses
 * Call: `ready` never starts, places, moves or ends a call, and a call up or starting anywhere is
 * left exactly as it is (`busy`, `here`).
 *
 * The session is always the caller's own, read from `CLAUDE_CODE_SESSION_ID` (which Claude Code
 * sets for its Bash tool and MCP servers); neither surface takes a session argument. It asks the
 * bridge on its private socket (`POST /api/tools/ready`) and never falls back to TCP. When the
 * bridge could not raise an existing page tab, this client opens the page in the default
 * browser, on the machine both run on.
 *
 * A missing or stale socket permits a detached bridge start. Startup leaves binding to the
 * normal Ready request, which can wait for the plugin's first inbox report to the new bridge.
 *
 * A bridge older than this client is restarted rather than handed back to the user as a chore:
 * one with no ready route at all, or one whose health reports an older version. The restart goes
 * through the bridge's own stop route, exactly as `vox stop` without `--hang-up`, so the bridge
 * still refuses while a call is up, starting, ending or placed; nothing here signals a process.
 * When that stop is refused, an older bridge that has ready is asked as it is (it answers `busy`
 * or `here`), and one without ready is reported as older with the bridge's own reason.
 *
 * Exit status of `vox ready`: 0 when the call is ready (or already up here); 1 when nothing was
 * readied (busy elsewhere, unknown session, unavailable, no bridge, no session id); 2 for a usage
 * error or a `VOX_PORT` that is not a port.
 *
 * @see ../../../docs/superpowers/specs/2026-12-09-ready-call.md
 */
import { setTimeout as sleep } from "node:timers/promises";
import { HEALTH_PATH, READY_PATH, readyResultSchema, type ReadyResult } from "@agtvox/contracts";
import { z } from "zod";
import { isConnectionFailure } from "./bridge-port.js";
import { companionPageUrl } from "./page-url.js";
import { readPackageVersion } from "./package-version.js";
import type { StopOutcome } from "./stop-command.js";
import { errorMessage } from "./util/error-message.js";
import { isNewerVersion } from "./util/version-order.js";

/** `vox ready --help`. */
export const READY_HELP = `usage: vox ready

Gets a voice call ready for this Claude Code session. It starts the bridge if needed (or
restarts it when it is older than this vox and no call is up), binds it here when no call is up or starting anywhere, and brings up the companion page.
It never starts a call. The user presses Call when they want to talk. Use it only when the
user asks for a call.

Exit status: 0 ready, 1 nothing readied (the output says why), 2 usage error.
`;

/** A usage error for `vox ready`: it takes no arguments besides help. */
export class ReadyUsageError extends Error {
  override readonly name = "ReadyUsageError";
}

/** Parses `vox ready`'s arguments: none, or `-h`/`--help`. */
export function parseReadyArgs(argv: readonly string[]): { readonly help: boolean } {
  if (argv.length === 0) return { help: false };
  if (argv.length === 1 && (argv[0] === "-h" || argv[0] === "--help")) return { help: true };
  throw new ReadyUsageError(`ready takes no arguments (got ${argv.join(" ")})`);
}

/**
 * How long a client waits for the bridge's answer: longer than the bridge's own deadline for
 * deciding (`READY_SERVER_DEADLINE_MS`) plus its page-raise allowance, so the bridge gives up
 * binding before the caller gives up waiting.
 */
const READY_TIMEOUT_MS = 20_000;

/** Allows the plugin's next idle poll and inbox report after a bridge comes up. */
const FIRST_REPORT_WAIT_MS = 7_000;
/** A cold Ready checks again when the bridge has explicitly refused an unresolved session. */
const FIRST_REPORT_RETRY_MS = 250;

/** Setup for allowing the single `vox ready` command to reach the private socket. */
const READY_SANDBOX_SETUP = "https://github.com/mike-north/agentvox/blob/main/docs/configuration.md#ready-with-the-sandbox-on";

/** What `ready` did, worded once for both surfaces; `ok` is false when nothing was readied. */
export interface ReadyOutcome {
  readonly ok: boolean;
  readonly text: string;
}

/** How the client reaches or starts its bridge and brings the page up. */
export interface ReadyDeps {
  /** A fetch over the bridge's private socket for `port`. */
  readonly fetch: typeof fetch;
  /** Starts the selected bridge, returning a refusal if it could not listen. */
  readonly start: (signal: AbortSignal) => Promise<string | null>;
  /**
   * Asks the selected bridge to exit as `vox stop` does without `--hang-up`, waiting until it is
   * gone; the bridge refuses while a call is not idle.
   */
  readonly stop: () => Promise<StopOutcome>;
  /**
   * Why a bridge started from here would refuse to run (missing voice settings), or null. Checked
   * before an older bridge is stopped, so a restart never leaves the user with no bridge.
   */
  readonly startRefusal: () => string | null;
  /**
   * Runs a restart's re-check, stop and start while no other `ready` on this port is doing the
   * same, so one caller's fresh bridge is never stopped by another that saw the old one.
   */
  readonly exclusive: <T>(work: () => Promise<T>) => Promise<T>;
  /** This client's own version; the bridge is restarted only when it reports an older one. */
  readonly version?: string;
  /** Asks the user's browser to open `url`; false when the opener could not be started. */
  readonly open: (url: string) => boolean;
}

/** The page address this client tried to open, and whether the browser opener was started. */
interface PageOpening {
  readonly url: string;
  readonly started: boolean;
}

/** Where the page is, claiming no more than this client knows about the browser it asked. */
function describePage(opening: PageOpening | null): string {
  if (opening === null) return "The Agent Vox page is in front";
  return opening.started
    ? `Asked the browser to open the Agent Vox page; if it did not appear, the user can open ${opening.url}`
    : `The Agent Vox page could not be opened from here; the user needs to open ${opening.url} in a browser on this machine`;
}

/** The words a person-facing agent relays for each decision; see `readyResultSchema`. */
function describe(result: ReadyResult, opening: PageOpening | null): ReadyOutcome {
  switch (result.outcome) {
    case "ready":
      return { ok: true, text: `Ready: Agent Vox is set to talk to this session (${result.session.label}). ${describePage(opening)}. No call has started; tell the user to press Call there when they want to talk.` };
    case "here":
      return {
        ok: true,
        text: `A call is already up or starting in this session; nothing changed.${result.pageRaised ? " The Agent Vox page is in front." : ""}`,
      };
    case "busy":
      return {
        ok: false,
        text: `Not readied: a call is ${result.starting ? "starting" : "up"} in ${result.session.label}. Nothing changed. The user can hang that call up first and then ask again.`,
      };
    case "unknown-session":
      return { ok: false, text: `Not readied: Agent Vox can't find this session. ${result.message}` };
    case "unavailable":
      return { ok: false, text: `Not readied: ${result.message}` };
  }
}

/** Connection errors before any Ready request could reach the bridge. */
function socketFailureCode(err: unknown): unknown {
  if (!(err instanceof TypeError) || !isConnectionFailure(err)) return undefined;
  const cause: unknown = err.cause;
  return cause instanceof Error && "code" in cause ? cause.code : undefined;
}

/** A missing socket and a stale socket are the only connection failures that permit startup. */
function canStartBridge(err: unknown): boolean {
  const code = socketFailureCode(err);
  return code === "ENOENT" || code === "ECONNREFUSED";
}

/** Words a socket failure by what the caller can do about it. */
function unreachable(err: unknown, port: number): string {
  if (err instanceof DOMException && err.name === "TimeoutError") {
    return "Agent Vox did not answer in time. It gives up binding before this wait ends, so nothing should have changed; try again.";
  }
  if (err instanceof TypeError && isConnectionFailure(err)) {
    const code = socketFailureCode(err);
    if (code === "EACCES" || code === "EPERM") {
      return `this process may not open Agent Vox's private socket. If the Bash sandbox is on, use the MCP ready tool or follow the vox ready sandbox setup at ${READY_SANDBOX_SETUP}.`;
    }
    return `No Agent Vox bridge is reachable on the private socket for port ${String(port)}. Run vox doctor to check the bridge.`;
  }
  return errorMessage(err);
}

/** How long the version check may take; health is answered without any work by the bridge. */
const HEALTH_TIMEOUT_MS = 2_000;

/** The part of `/api/health` that names the running bridge's build. */
const healthVersionSchema = z.looseObject({ version: z.string().min(1) });

/**
 * The running bridge's version from its health route; null when it has none to give or cannot be
 * read, which never triggers a restart on its own. A connection failure is rethrown so the caller
 * can start a bridge.
 */
async function bridgeVersion(port: number, deps: ReadyDeps, signal: AbortSignal): Promise<string | null> {
  let res: Response;
  try {
    res = await deps.fetch(`http://127.0.0.1:${String(port)}${HEALTH_PATH}`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(HEALTH_TIMEOUT_MS)]),
    });
  } catch (err) {
    if (canStartBridge(err) || socketFailureCode(err) !== undefined) throw err;
    signal.throwIfAborted();
    return null;
  }
  if (!res.ok) return null;
  const parsed = healthVersionSchema.safeParse(await res.json().catch(() => null));
  return parsed.success ? parsed.data.version : null;
}

/** The bridge's reason for refusing to stop, without `vox stop`'s prefix and line ending. */
function stopReason(outcome: StopOutcome): string {
  const reason = outcome.stderr.trim().replace(/^vox: /, "");
  return reason === "" ? "it would not stop" : reason;
}

/**
 * Asks the bridge on `port` to get a call ready for `sessionId`, opening the page when the bridge
 * could not raise one. A detached startup has its own deadline, so it cannot use up the time
 * the bridge needs to decide. Cancellation ends waiting and suppresses the browser launch.
 */
export async function readyCall(port: number, sessionId: string | null, deps: ReadyDeps, caller?: AbortSignal): Promise<ReadyOutcome> {
  if (sessionId === null) {
    return { ok: false, text: "Not readied: this must run inside a Claude Code session (CLAUDE_CODE_SESSION_ID is not set)." };
  }
  const lifetime = caller ?? new AbortController().signal;
  const deadline = (): AbortSignal => AbortSignal.any([lifetime, AbortSignal.timeout(READY_TIMEOUT_MS)]);
  let signal = deadline();
  const ask = (): Promise<Response> => deps.fetch(`http://127.0.0.1:${String(port)}${READY_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId }),
    signal,
  });
  const ownVersion = deps.version ?? readPackageVersion();
  /** The version of the older bridge this call restarted ("older" when it could not say), or null. */
  const restarted: { from: string | null } = { from: null };
  let result: ReadyResult;
  try {
    signal.throwIfAborted();
    let waitForReportUntil = 0;
    /** Starts a bridge; once `started` it runs to the end even if the caller has gone. */
    const startAndAsk = async (lifetimeOfStart: AbortSignal): Promise<Response> => {
      const refusal = await deps.start(lifetimeOfStart);
      lifetime.throwIfAborted();
      signal = deadline();
      waitForReportUntil = performance.now() + FIRST_REPORT_WAIT_MS;
      // A concurrent launch may have won the port. Only an answer over the socket can ready it.
      return ask().catch((retryError: unknown) => {
        if (refusal !== null && canStartBridge(retryError)) throw new Error(refusal);
        throw retryError;
      });
    };
    /**
     * Replaces an older bridge: null with the new bridge's answer, or the reason it stayed. The
     * start after a successful stop ignores cancellation: a stopped bridge must be replaced.
     */
    const restart = async (from: string): Promise<{ readonly refused: string } | { readonly res: Response }> => {
      const cannotStart = deps.startRefusal();
      if (cannotStart !== null) return { refused: `this vox could not start a replacement, so it was left running. ${cannotStart}` };
      const stopped = await deps.stop();
      if (stopped.code !== 0) return { refused: stopReason(stopped) };
      restarted.from = from;
      try {
        return { res: await startAndAsk(new AbortController().signal) };
      } catch (err) {
        if (caller?.aborted === true) throw err;
        const was = from === "older" ? "an older version" : `version ${from}`;
        throw new Error(`stopped the older Agent Vox (${was}) but could not start this one: ${unreachable(err, port)}`);
      }
    };
    let res: Response;
    let running: string | null;
    try {
      running = await bridgeVersion(port, deps, signal);
    } catch (err) {
      if (!canStartBridge(err)) throw err;
      running = null;
    }
    try {
      if (running !== null && isNewerVersion(ownVersion, running)) {
        res = await deps.exclusive(async () => {
          // Another ready may have replaced it while this one waited.
          const now = await bridgeVersion(port, deps, signal);
          if (now === null || !isNewerVersion(ownVersion, now)) return ask();
          const replaced = await restart(now);
          return "res" in replaced ? replaced.res : ask();
        });
      } else {
        res = await ask();
      }
    } catch (err) {
      if (!canStartBridge(err) || restarted.from !== null) throw err;
      res = await startAndAsk(lifetime);
    }
    if (res.status === 404 && restarted.from === null) {
      // Older than ready itself, and too old to say its version; a stop that works restarts it.
      const outcome = await deps.exclusive(async (): Promise<{ readonly refused: string } | { readonly res: Response }> => {
        const again = await ask();
        return again.status === 404 ? restart("older") : { res: again };
      });
      if ("refused" in outcome) {
        return { ok: false, text: `Not readied: the running Agent Vox is older than this vox and has no ready, and it could not be restarted: ${outcome.refused}` };
      }
      res = outcome.res;
    }
    for (;;) {
      if (res.status === 404) {
        return { ok: false, text: "Not readied: the Agent Vox bridge that answered has no ready even after a restart; run vox doctor to see which one is running." };
      }
      if (!res.ok) return { ok: false, text: `Not readied: the bridge answered ${String(res.status)}.` };
      const parsed = readyResultSchema.safeParse(await res.json());
      signal.throwIfAborted();
      if (!parsed.success) return { ok: false, text: "Not readied: the bridge's answer was not understood." };
      result = parsed.data;
      // Only an explicit unknown-session receipt guarantees there was no bind to repeat.
      if (result.outcome !== "unknown-session" || performance.now() >= waitForReportUntil) break;
      await sleep(FIRST_REPORT_RETRY_MS, undefined, { signal });
      res = await ask();
    }
  } catch (err) {
    if (caller?.aborted === true) {
      const stopped = restarted.from === null ? "" : " The older Agent Vox was already stopped and a new one is starting.";
      return { ok: false, text: `Not readied: the request was cancelled.${stopped}` };
    }
    return { ok: false, text: `Not readied: ${unreachable(err, port)}` };
  }
  let opening: PageOpening | null = null;
  if (result.outcome === "ready" && !result.pageRaised) {
    const url = companionPageUrl(port, null);
    opening = { url, started: deps.open(url) };
  }
  const outcome = describe(result, opening);
  if (restarted.from === null) return outcome;
  const was = restarted.from === "older" ? "an older version" : `version ${restarted.from}`;
  return { ...outcome, text: `Restarted Agent Vox (it was ${was}; this vox is ${ownVersion}). ${outcome.text}` };
}
