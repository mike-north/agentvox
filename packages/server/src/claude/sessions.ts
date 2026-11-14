/**
 * Discovery and resolution of Claude Code sessions.
 *
 * `claude agents --json` is the source of truth for which sessions exist. Only *interactive*
 * sessions own an inbox socket (`<socketDir>/<pid>.sock`) and so can be bound as a voice target;
 * background sessions are listed for completeness but never resolved. This module turns a user's
 * loose selector (`--session <name|id|pid>`), or the `/voice` launch environment, into a
 * {@link BoundSession}, failing with messages the CLI can print verbatim.
 */
import { stat } from "node:fs/promises";
import { basename, join, relative, isAbsolute } from "node:path";
import { CLAUDE_SOCKET_DIR } from "../config.js";
import { detectInterruptCapability } from "./interrupt.js";
import { execRunCommand, type RunCommand } from "./run-command.js";
import type { BoundSession, InterruptCapability } from "./bound-session.js";
import type { EventSink } from "../observability/events.js";

/** A session running in a terminal; owns an inbox socket named after its pid. */
export interface InteractiveAgent {
  readonly kind: "interactive";
  readonly pid: number;
  readonly cwd: string;
  readonly startedAt: number;
  readonly sessionId: string;
  readonly name: string | null;
  readonly status: string | null;
}

/** A detached session managed by Claude Code; has no pid and no inbox socket. */
export interface BackgroundAgent {
  readonly kind: "background";
  readonly id: string;
  readonly cwd: string;
  readonly startedAt: number;
  readonly sessionId: string;
  readonly name: string | null;
  readonly state: string | null;
}

/** One entry of `claude agents --json`. Unknown extra fields are ignored. */
export type ClaudeAgent = InteractiveAgent | BackgroundAgent;

/** Shortest sessionId prefix accepted as a selector; shorter prefixes are too collision-prone. */
export const MIN_SESSION_ID_PREFIX = 6;

/** Raised when a selector cannot be resolved to exactly one usable interactive session. */
export class SessionResolutionError extends Error {
  override readonly name = "SessionResolutionError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(entry: Record<string, unknown>, key: string): string | null {
  const value = entry[key];
  return typeof value === "string" ? value : null;
}

function numberField(entry: Record<string, unknown>, key: string): number | null {
  const value = entry[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Normalizes one raw entry; returns null when required identity fields are missing. */
function parseAgent(entry: unknown): ClaudeAgent | null {
  if (!isRecord(entry)) return null;
  const sessionId = stringField(entry, "sessionId");
  const cwd = stringField(entry, "cwd");
  if (sessionId === null || cwd === null) return null;
  const common = { cwd, sessionId, startedAt: numberField(entry, "startedAt") ?? 0, name: stringField(entry, "name") };
  if (entry["kind"] === "interactive") {
    const pid = numberField(entry, "pid");
    if (pid === null) return null;
    return { kind: "interactive", pid, status: stringField(entry, "status"), ...common };
  }
  if (entry["kind"] === "background") {
    const id = stringField(entry, "id");
    if (id === null) return null;
    return { kind: "background", id, state: stringField(entry, "state"), ...common };
  }
  return null;
}

/**
 * Parses `claude agents --json` output. Throws if the text is not a JSON array; silently skips
 * individual entries that are malformed or of an unknown kind so new Claude Code versions
 * cannot break discovery.
 */
export function parseClaudeAgents(json: string): ClaudeAgent[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) throw new Error("expected `claude agents --json` to print a JSON array");
  const agents: ClaudeAgent[] = [];
  for (const entry of parsed) {
    const agent = parseAgent(entry);
    if (agent) agents.push(agent);
  }
  return agents;
}

/** Lists every Claude Code session known to this machine. */
export async function listClaudeSessions(runCommand: RunCommand = execRunCommand, emit?: EventSink): Promise<ClaudeAgent[]> {
  let output: string;
  try {
    output = await runCommand("claude", ["agents", "--json"]);
  } catch (error) {
    throw new SessionResolutionError(
      `Could not list Claude Code sessions (\`claude agents --json\` failed: ${errorMessage(error)})`,
    );
  }
  try {
    return parseClaudeAgents(output);
  } catch {
    emit?.({ level: "debug", src: "bridge", kind: "session.list-unusable", msg: "Claude Code session listing output was unusable", data: { length: Buffer.byteLength(output) } });
    throw new SessionResolutionError("Could not list Claude Code sessions here. Session listing may be turned off in this environment.");
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Options for {@link resolveSession}. */
export interface ResolveSessionOptions {
  /** Directory the caller was launched from; used to pick a session when no selector is given. */
  readonly cwd: string;
  /** Directory holding `<pid>.sock` inbox sockets. Defaults to {@link CLAUDE_SOCKET_DIR}. */
  readonly socketDir?: string;
  readonly runCommand?: RunCommand;
  /** Records unusable listing metadata without retaining its contents. */
  readonly emit?: EventSink;
  /** Injectable interrupt detection; defaults to {@link detectInterruptCapability}. */
  readonly detectInterrupt?: (pid: number) => Promise<InterruptCapability>;
}

function describeAgent(agent: InteractiveAgent): string {
  return `${agent.name ?? "(unnamed)"}  cwd=${agent.cwd}  pid=${String(agent.pid)}`;
}

function listCandidates(agents: readonly InteractiveAgent[]): string {
  return agents.map((agent) => `  - ${describeAgent(agent)}`).join("\n");
}

/**
 * The way forward when no interactive session exists at all: a selector cannot help, so the
 * message names how a session gets a bridge in the first place.
 */
const NO_SESSIONS_RUNNING =
  "No interactive Claude Code sessions are running. Start Claude Code and run /vox:voice in it, " +
  "or run vox start from that session's directory.";

/** True when `parent` equals `child` or is an ancestor directory of it. */
function isSameOrParentDir(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Picks the single interactive session matching `selector`, or throws with candidates listed. */
function matchSelector(selector: string, interactive: readonly InteractiveAgent[]): InteractiveAgent {
  const needle = selector.trim();
  const lower = needle.toLowerCase();
  const steps: readonly (() => readonly InteractiveAgent[])[] = [
    () => interactive.filter((a) => a.sessionId === needle),
    () =>
      needle.length >= MIN_SESSION_ID_PREFIX ? interactive.filter((a) => a.sessionId.startsWith(needle)) : [],
    () => (/^\d+$/.test(needle) ? interactive.filter((a) => a.pid === Number(needle)) : []),
    () => interactive.filter((a) => a.name?.toLowerCase() === lower),
    () => interactive.filter((a) => a.name?.toLowerCase().includes(lower) === true),
  ];
  for (const step of steps) {
    const matches = step();
    if (matches.length === 1 && matches[0]) return matches[0];
    if (matches.length > 1) {
      throw new SessionResolutionError(
        `"${selector}" matches ${String(matches.length)} sessions; be more specific:\n${listCandidates(matches)}`,
      );
    }
  }
  throw new SessionResolutionError(
    interactive.length === 0
      ? `No interactive Claude Code session matches "${selector}".\n${NO_SESSIONS_RUNNING}`
      : `No interactive Claude Code session matches "${selector}". Available sessions:\n${listCandidates(interactive)}`,
  );
}

/**
 * With no selector: the one session whose cwd is exactly `cwd`; failing that, the one whose cwd
 * is an ancestor of `cwd`. An exact match outranks ancestors so a session in a repo root does not
 * make a session in a nested worktree ambiguous.
 */
function matchByCwd(cwd: string, interactive: readonly InteractiveAgent[]): InteractiveAgent {
  const exact = interactive.filter((a) => a.cwd === cwd);
  const matches = exact.length > 0 ? exact : interactive.filter((a) => isSameOrParentDir(a.cwd, cwd));
  if (matches.length === 1 && matches[0]) return matches[0];
  if (matches.length > 1) {
    throw new SessionResolutionError(
      `${String(matches.length)} Claude Code sessions are running in ${exact.length > 0 ? "" : "or above "}${cwd}; pass --session to choose one:\n${listCandidates(matches)}`,
    );
  }
  if (interactive.length === 0) {
    throw new SessionResolutionError(`No Claude Code session found for ${cwd}.\n${NO_SESSIONS_RUNNING}`);
  }
  throw new SessionResolutionError(
    `No Claude Code session found for ${cwd}; pass --session <name|id|pid>, or run /vox:voice in the session you want.\nSessions running:\n${listCandidates(interactive)}`,
  );
}

async function assertSocketExists(socketPath: string): Promise<void> {
  try {
    await stat(socketPath);
  } catch {
    throw new SessionResolutionError(
      `Inbox socket not found at ${socketPath}. The session may have exited, or this Claude Code version does not bind inbox sockets.`,
    );
  }
}

/**
 * Resolves `selector` (or, if absent, `opts.cwd`) to a bound interactive session.
 * Selector precedence: exact sessionId, sessionId prefix (>= 6 chars), pid, exact name
 * (case-insensitive), unique name substring. Throws {@link SessionResolutionError} with a
 * printable message when nothing, or more than one session, matches or the socket is missing.
 */
export async function resolveSession(
  selector: string | undefined,
  opts: ResolveSessionOptions,
): Promise<BoundSession> {
  const agents = await listClaudeSessions(opts.runCommand, opts.emit);
  const interactive = agents.filter((a): a is InteractiveAgent => a.kind === "interactive");
  const trimmed = selector?.trim();
  const agent = trimmed ? matchSelector(trimmed, interactive) : matchByCwd(opts.cwd, interactive);

  const socketPath = join(opts.socketDir ?? CLAUDE_SOCKET_DIR, `${String(agent.pid)}.sock`);
  await assertSocketExists(socketPath);
  const detect = opts.detectInterrupt ?? ((pid: number) => detectInterruptCapability(pid, opts.runCommand ? { runCommand: opts.runCommand } : {}));
  return {
    sessionId: agent.sessionId,
    socketPath,
    token: null,
    label: agent.name ?? basename(agent.cwd),
    cwd: agent.cwd,
    interrupt: await detect(agent.pid),
  };
}

/** Options for {@link boundSessionFromEnv}. */
export interface BoundSessionFromEnvOptions {
  /** Session id passed explicitly by the CLI, when the `/voice` command knows it. */
  readonly sessionId?: string;
  /** Working directory of the session, when known. */
  readonly cwd?: string;
  readonly runCommand?: RunCommand;
  readonly detectInterrupt?: (pid: number, env: Readonly<Record<string, string | undefined>>) => Promise<InterruptCapability>;
}

/** Extracts the owning pid from an inbox socket path (`.../<pid>.sock`), or null. */
export function pidFromSocketPath(socketPath: string): number | null {
  const name = basename(socketPath);
  if (/^-\d+\.sock$/.test(name)) return null;
  const match = /(\d+)\.sock$/.exec(name);
  const pid = match?.[1] === undefined ? 0 : Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Builds a {@link BoundSession} from the environment Claude Code gives a process launched inside
 * a session (the `/voice` path): `CLAUDE_CODE_MESSAGING_SOCKET` (required) and
 * `CLAUDE_CODE_MESSAGING_TOKEN` (optional). When the session id or cwd were not passed
 * explicitly, they are looked up best-effort from `claude agents --json` by the socket's pid;
 * lookup failure leaves them null rather than failing the bind.
 */
export async function boundSessionFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  opts: BoundSessionFromEnvOptions = {},
): Promise<BoundSession> {
  const socketPath = env["CLAUDE_CODE_MESSAGING_SOCKET"];
  if (socketPath === undefined || socketPath === "") {
    throw new SessionResolutionError(
      "CLAUDE_CODE_MESSAGING_SOCKET is not set; run this from inside a Claude Code session or pass --session.",
    );
  }
  const token = env["CLAUDE_CODE_MESSAGING_TOKEN"];
  const pid = pidFromSocketPath(socketPath);

  let sessionId = opts.sessionId ?? null;
  let cwd = opts.cwd ?? null;
  let name: string | null = null;
  if (pid !== null && (sessionId === null || cwd === null)) {
    try {
      const match = (await listClaudeSessions(opts.runCommand)).find((a) => a.kind === "interactive" && a.pid === pid);
      sessionId ??= match?.sessionId ?? null;
      cwd ??= match?.cwd ?? null;
      name = match?.name ?? null;
    } catch {
      // Best-effort enrichment only; the socket alone is enough to inject messages.
    }
  }

  const detect =
    opts.detectInterrupt ??
    ((p: number, e: Readonly<Record<string, string | undefined>>) =>
      detectInterruptCapability(p, { env: e, ...(opts.runCommand ? { runCommand: opts.runCommand } : {}) }));
  const interrupt: InterruptCapability = pid === null ? { kind: "none" } : await detect(pid, env);

  return {
    sessionId,
    socketPath,
    token: token === undefined || token === "" ? null : token,
    label: name ?? (cwd === null ? "Claude Code" : basename(cwd)),
    cwd,
    interrupt,
  };
}
