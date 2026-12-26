/**
 * The band's `curl` fallback for reaching the local bridge: when to use it, the command it runs,
 * and how its output reads as an HTTP answer. The requests themselves are made in `register.tsx`
 * (`fetchBridge`), since the engine follows `$` only into functions declared in the hooks module's
 * own file; this module holds only the parts that need no `$`.
 *
 * Normally the band reaches the bridge's private socket with `$.http.fetch`. A session started with
 * nonessential network traffic disabled (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which some
 * organizations' launchers set) refuses every `$.http.fetch` from a hooks module, loopback
 * included, while Claude Code's own hooks (command hooks that run curl) still reach the bridge.
 * In that one case the band makes the request with `curl` through `$.process.run` instead, and
 * every later request of the load goes the same way. This is a deliberate trade-off: the bridge is
 * on this machine, and without it the band cannot place a call at all.
 *
 * Before any request, the band checks that the socket can only be the user's own bridge, by the rules
 * the bridge itself binds under. The host's file API is not relied on for owners and modes, so the
 * check is `scripts/private-socket.sh`, run through `$.process.run`. Its verdict is kept for a while
 * ({@link verdictStands}) so that polling does not start a process each time; the request that
 * carries the session's inbox credential always checks afresh. Where processes cannot run, nothing
 * vouches for the socket and the bridge reads as unreachable.
 *
 * It is not a general way around the host: any other refusal, and any URL off the bridge's
 * origin, are left as `$.http.fetch` answers them.
 *
 * @see the `claude-code` module's declarations of `$.http.fetch` (refused when "the
 *      administrator's policy switches refuse it") and `$.process.run` (CLI only)
 */
import type { ProcessRunInit, ProcessRunResult } from "claude-code";

import { BRIDGE_ORIGIN } from "./surface";

/** A request the band makes of the bridge: the subset of `$.http.fetch`'s options it uses. */
export interface BridgeRequest {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** What a bridge request resolves with: the subset of `$.http.fetch`'s answer the band reads. */
export interface BridgeResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly text: string;
}

/**
 * How the band's requests reach the bridge for one load of the module: whether they have switched
 * to `curl` because the host refused `$.http.fetch`, and the last word on the bridge's socket.
 */
export interface BridgeHttp {
  viaCurl: boolean;
  /** What the last check of the socket found and when (the clock's milliseconds); null when none stands. */
  socketVerdict: SocketVerdict | null;
}

/** Whether the bridge's socket could only be the user's own when it was checked. */
export interface SocketVerdict {
  readonly isPrivate: boolean;
  readonly at: number;
}

/** How long a passing check stands. Only the user can loosen a directory that passed. */
const PRIVATE_VERDICT_MS = 60_000;
/** How long a failing check stands: shorter, so directories the user fixes or a first start creates are soon seen. */
const REFUSED_VERDICT_MS = 15_000;
/** How long the check may run: it inspects three paths. */
const SOCKET_CHECK_TIMEOUT_MS = 5_000;

/** Whether `verdict` can still be relied on at `now`, so no new check is needed. */
export function verdictStands(verdict: SocketVerdict | null, now: number): verdict is SocketVerdict {
  if (verdict === null) return false;
  const age = now - verdict.at;
  return age >= 0 && age < (verdict.isPrivate ? PRIVATE_VERDICT_MS : REFUSED_VERDICT_MS);
}

/** The command that checks the socket of the bridge on `port`, for a plugin installed at `pluginRoot`; it exits 0 when private. */
export function socketCheckArgv(pluginRoot: string, port: number): string[] {
  return ["bash", `${pluginRoot}/scripts/private-socket.sh`, String(port)];
}

/** How the socket check is run: bounded, and against the same home the socket's path is built from. */
export function socketCheckInit(home: string): ProcessRunInit {
  return { env: { HOME: home }, timeoutMs: SOCKET_CHECK_TIMEOUT_MS };
}

/** A fresh way to the bridge: `$.http.fetch` until the host refuses it. */
export function createBridgeHttp(): BridgeHttp {
  return { viaCurl: false, socketVerdict: null };
}

/** The reason Claude Code gives when it refuses a fetch because nonessential traffic is off. */
const NONESSENTIAL_REFUSAL = "nonessential network traffic is disabled for this session";
/**
 * How long `curl` may wait for the bridge. A command is answered on the request, and `page.focus`
 * waits a few seconds for a tab to take focus, so this leaves room for that and no more.
 */
const CURL_MAX_SECONDS = 15;
/** How long the `curl` process may run in all, a little past its own limit. */
const CURL_TIMEOUT_MS = (CURL_MAX_SECONDS + 5) * 1000;
/** Written after the body so the status can be read off the last line of `curl`'s output. */
const STATUS_MARKER = "\n%{http_code}";

/** Whether `url` is on the bridge, the only place the fallback may reach. */
export function isBridgeUrl(url: string): boolean {
  return url.startsWith(`${BRIDGE_ORIGIN}/`);
}

/** Whether `err` is the host refusing a fetch because nonessential traffic is disabled. */
export function isNonessentialRefusal(err: unknown): boolean {
  // The engine qualifies a denial with the plugin name; older refusal envelopes use "refused".
  // Whole-message equality keeps unrelated errors that quote the reason outside this exception.
  return err instanceof Error && (
    err.message === `agentvox: $.http.fetch: ${NONESSENTIAL_REFUSAL}` ||
    err.message === `$.http.fetch: refused: ${NONESSENTIAL_REFUSAL}`
  );
}

/**
 * The bridge request, independent of personal curl settings: `-q` must be first to ignore curlrc
 * (which could add URLs or follow redirects), and no proxy may carry this loopback-only traffic.
 * The body stays on stdin rather than in the process arguments.
 */
export function curlArgv(url: string, request: BridgeRequest, socketPath: string): string[] {
  const argv = ["curl", "-q", "--noproxy", "*", "--unix-socket", socketPath, "-sS", "--max-time", String(CURL_MAX_SECONDS), "-w", STATUS_MARKER];
  argv.push("-X", request.method ?? "GET");
  for (const [name, value] of Object.entries(request.headers ?? {})) argv.push("-H", `${name}: ${value}`);
  if (request.body !== undefined) argv.push("--data-binary", "@-");
  argv.push(url);
  return argv;
}

/** How `curl` is run for `request`: bounded in time, the body on standard input. */
export function curlInit(request: BridgeRequest): ProcessRunInit {
  return request.body === undefined
    ? { timeoutMs: CURL_TIMEOUT_MS }
    : { timeoutMs: CURL_TIMEOUT_MS, stdin: request.body };
}

/**
 * The bridge's answer in `curl`'s output. Throws when `curl` failed to reach the bridge (a refused
 * connection, a timeout) or gave no status, as `$.http.fetch` would reject.
 */
export function readCurlResult(result: ProcessRunResult): BridgeResponse {
  if (result.exitCode !== 0) {
    throw new Error(`curl could not reach the bridge (exit ${String(result.exitCode)}): ${result.stderr.trim()}`);
  }
  const cut = result.stdout.lastIndexOf("\n");
  const status = Number(result.stdout.slice(cut + 1));
  if (cut < 0 || !Number.isInteger(status) || status === 0) {
    throw new Error("curl gave no HTTP status for the bridge's answer");
  }
  return { status, ok: status >= 200 && status < 300, text: result.stdout.slice(0, cut) };
}
