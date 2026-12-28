/**
 * The scratch Claude Code session a loop run talks to: a real interactive `claude` in an hc
 * terminal, working in the run's own directory, that can reach only the run's own bridge.
 *
 * What keeps it to the run's bridge, each proved before the call ({@link ScratchSession.proveBeforeCall}):
 *  - **No settings files at all** (`--setting-sources ""`): none of the user's, nor any checkout's
 *    project or local settings, so no hooks, allow rules or enabled plugins load but the run's own.
 *  - **The run's own settings** (`--settings <file>`, from {@link scratchSettings}): the installed
 *    `vox` plugin switched off by name, auto memory off (it writes into the user's config), only
 *    the allow rules the scenario names, the shell-only {@link LISTEN_TOOL} denied, and the
 *    {@link ./port-guard.ts port guard} on `SessionStart` and every `PreToolUse`. The guard refuses
 *    any tool call naming port 7331, so the session cannot reach the live bridge whatever it
 *    decides to try. Its log proves it loaded before the call and saw every tool call after it.
 *  - **A plugin copy** of the checkout's with its bridge port and socket patched to the run's.
 *    Runtime files are scanned for the live port and real-home socket paths.
 *  - **One MCP server or none** (`--strict-mcp-config`): the checkout's `vox mcp` on the run's port
 *    when the scenario checks the `say` tool, and none when it checks `vox say` on the command line.
 *  - **A run-local `vox` wrapper** first on the Bash `PATH`, setting the bridge's home before it
 *    executes the checkout's `vox`, with `VOX_PORT` set, through the guard's
 *    `SessionStart` (Claude Code's shell snapshot rebuilds `PATH` from a login shell, so an entry
 *    passed in the process environment alone would not survive).
 *  - **The kernel rule** of `scripts/test-sandboxed.sh`: `claude` starts under it inside the
 *    terminal, so the session and everything it starts (Bash, hooks, MCP servers) cannot connect
 *    to 7331 or the probe port however the address is spelled. The wrapper refuses to start
 *    (exit 78) where it cannot apply the rule, and the guard proves the rule from inside the
 *    session at its start.
 *
 * The terminal is ended by the id `hc run` returned for it, never by a pattern.
 */
import { randomUUID } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { exec } from "./system.js";
import { LIVE_BRIDGE_PORT } from "./bridge.js";
import { GIT_REPOSITORY_ENV } from "./child-env.js";
import { patchScratchPlugin } from "./settled-delivery.js";
import { readGuardLog, type GuardConfig, type GuardRecord } from "./port-guard.js";

/** The installed plugin's id in a user's settings, switched off for the scratch session. */
const INSTALLED_PLUGIN_ID = "agentvox@agentvox";
/** The old identity may still be enabled during migration, and must not join a scratch call. */
const LEGACY_PLUGIN_ID = "vox@agentvox";

/** The guard hook program: this directory's `port-guard.ts`, run by Node directly. */
const GUARD_PROGRAM = join(dirname(fileURLToPath(import.meta.url)), "port-guard.ts");
const SAY_GATE_PROGRAM = join(dirname(fileURLToPath(import.meta.url)), "say-gate.ts");

/**
 * The repository's kernel-rule wrapper, from the harness's own checkout (not the one under test):
 * the harness owns its safety. It denies 7331, its canary port and `VOX_TEST_GUARD_EXTRA_PORTS`;
 * for an agent session (`VOX_TEST_GUARD_AGENT_SESSION=1`) also running the programs that start a
 * command outside the sandbox (Herdr's `hc`, `open`, `osascript`) and connecting to Herdr's socket,
 * the user's bridge sockets and `VOX_TEST_GUARD_EXTRA_SOCKET_DIRS`.
 */
export const SANDBOX_WRAPPER = join(dirname(fileURLToPath(import.meta.url)), "../../../../scripts/test-sandboxed.sh");

/** The wrapper's canary port: a process under its rule finds it denied, not merely closed. */
export const SANDBOX_CANARY_PORT = 9;

/**
 * Clears inherited Git repository context and Claude session markers inside the terminal,
 * because hc starts it with the daemon's environment. The scratch session must use its own
 * repository and must bind independently of any Claude session that started the daemon.
 */
const SCRUB_SESSION_ENV = `unset ${[...GIT_REPOSITORY_ENV].join(" ")}; ` + 'for v in $(env | sed -n "s/^\\(CLAUDE[A-Za-z0-9_]*\\)=.*/\\1/p"); do unset "$v"; done; exec "$@"';

/** One patch to the scratch plugin: a file, the text it must hold exactly once, and its replacement. */
interface PortPatch {
  readonly file: string;
  readonly from: string;
  readonly to: (port: number) => string;
}

/** Where the plugin names the bridge's port: the hooks' origin and the band's port constant. */
const PORT_PATCHES: readonly PortPatch[] = [
  { file: "scripts/bridge-hook.sh", from: `ORIGIN="http://127.0.0.1:${String(LIVE_BRIDGE_PORT)}"`, to: (p) => `ORIGIN="http://127.0.0.1:${String(p)}"` },
  { file: "scripts/bridge-hook.sh", from: `SOCKET="\${BRIDGE_HOME}/.agentvox/run/${String(LIVE_BRIDGE_PORT)}.sock"`, to: (p) => `SOCKET="\${BRIDGE_HOME}/.agentvox/run/${String(p)}.sock"` },
  { file: "hooks/surface.ts", from: `export const BRIDGE_PORT = ${String(LIVE_BRIDGE_PORT)};`, to: (p) => `export const BRIDGE_PORT = ${String(p)};` },
];

/** Paths in the copied plugin that must refer to the run's bridge home, never the user's. */
const SOCKET_PATCHES = [
  { file: "scripts/bridge-hook.sh", from: 'BRIDGE_HOME="${HOME:-}"', to: (home: string) => `BRIDGE_HOME=${shellQuote(home)}` },
  { file: "scripts/start-bridge.sh", from: 'BRIDGE_HOME="${HOME}"', to: (home: string) => `BRIDGE_HOME=${shellQuote(home)}` },
  { file: "hooks/register.tsx", from: 'const home = await $.env.get("HOME");\n  if (home === undefined || home === "") throw new Error("HOME is unavailable");\n  const socketPath = `${home}/.agentvox/run/${String(BRIDGE_PORT)}.sock`;', to: (home: string) => `const home = ${JSON.stringify(home)};\n  const socketPath = ${JSON.stringify(join(home, ".agentvox/run"))} + \`/\${String(BRIDGE_PORT)}.sock\`;` },
] as const;

/**
 * Spellings of the socket directory that cannot be the user's in a patched copy: each file's own
 * `BRIDGE_HOME` (patched above), the home a caller passes `private-socket.sh`, and refusal text.
 */
const SAFE_SOCKET_SPELLINGS: readonly { readonly file: string; readonly text: string }[] = [
  { file: "scripts/bridge-hook.sh", text: "${BRIDGE_HOME}/.agentvox/run" },
  { file: "scripts/start-bridge.sh", text: "${BRIDGE_HOME}/.agentvox/run" },
  { file: "scripts/private-socket.sh", text: "$1/.agentvox/run" },
  { file: "scripts/start-bridge.sh", text: "won't start: ~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run)" },
];

/** Files of the plugin copy that never run or reach the model in a session: release notes and tests. */
function isInert(rel: string): boolean {
  const parts = rel.split(sep);
  return rel === "CHANGELOG.md" || parts.includes("test") || parts.includes("testing") || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel);
}

/**
 * Lines of the plugin that name 7331 and are known not to reach it from a scratch session, each
 * with the reason. A change to one of these lines fails the copy until it is looked at again.
 */
export const KNOWN_DEFAULTS: readonly { readonly file: string; readonly line: string; readonly why: string }[] = [
  { file: "scripts/start-bridge.sh", line: 'PORT=$(bridge_port "${VOX_PORT-7331}") || exit 2', why: "the default when VOX_PORT is unset; the session's VOX_PORT is the run's port" },
  ...["is empty.", "has characters other than digits.", "is outside 1 to 65535."].map((what) => ({
    file: "scripts/start-bridge.sh",
    line: `echo "vox: VOX_PORT ${what} Use a whole number from 1 to 65535, or unset it to use 7331." >&2`,
    why: "an error message naming the default, which refuses rather than connects",
  })),
];

/** One line of a plugin file that names the port: its 1-based number and its text, trimmed. */
export interface PortMention {
  readonly line: number;
  readonly text: string;
}

/** The lines of one plugin file that name `port` and are neither a comment nor a known default. */
export function livePortMentions(rel: string, text: string, port: number): PortMention[] {
  const needle = new RegExp(`(?<!\\d)${String(port)}(?!\\d)`);
  return text
    .split("\n")
    .map((line, index) => ({ line: index + 1, text: line.trim() }))
    .filter((m) => needle.test(m.text))
    .filter((m) => !/^(?:\/\/|\/\*|\*|#(?!!))/.test(m.text))
    .filter((m) => !KNOWN_DEFAULTS.some((d) => d.file === rel && d.line === m.text));
}

/** The longest line text a refusal quotes: enough to recognize the line, short enough to read. */
const QUOTED_LINE_CHARS = 200;

/**
 * Why a plugin copy was refused, for the person whose plugin change tripped it: each line by file,
 * number and text (reply tokens masked, cut short), and what to do about it.
 */
export function describeLiveMentions(mentions: readonly { readonly file: string; readonly mention: PortMention }[]): string {
  const lines = mentions.map(({ file, mention }) => {
    const text = mention.text.replace(/vrt_[A-Za-z0-9_-]+/g, "vrt_…");
    return `${file}:${String(mention.line)}: ${text.length > QUOTED_LINE_CHARS ? `${text.slice(0, QUOTED_LINE_CHARS)}…` : text}`;
  });
  return (
    `plugin copy: still names ${String(LIVE_BRIDGE_PORT)} on ${String(lines.length)} line${lines.length === 1 ? "" : "s"}: ${lines.join("; ")}. ` +
    `If a mention cannot reach the bridge from a scratch session (a message, or a default the session's VOX_PORT overrides), add the line exactly, with why, to KNOWN_DEFAULTS in packages/server/e2e/harness/scratch-session.ts; otherwise patch it to the run's port as PORT_PATCHES does`
  );
}

/** Every file under `dir`, relative to it. */
function filesUnder(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path, base) : [relative(base, path)];
  });
}

/**
 * Copies the checkout's plugin into `dest` with its bridge port and home patched to the run's,
 * then refuses runtime references to the live port or a socket outside that home.
 */
export function copyPluginForPort(checkout: string, dest: string, port: number, bridgeHome: string): void {
  cpSync(join(checkout, "agent-plugins/agentvox"), dest, {
    recursive: true,
    filter: (src) => !src.includes("/node_modules"),
  });
  for (const patch of PORT_PATCHES) {
    const path = join(dest, patch.file);
    const text = readFileSync(path, "utf8");
    const count = text.split(patch.from).length - 1;
    if (count !== 1) throw new Error(`plugin copy: expected "${patch.from}" once in ${patch.file}, found ${String(count)}`);
    writeFileSync(path, text.replace(patch.from, patch.to(port)));
  }
  for (const patch of SOCKET_PATCHES) {
    const path = join(dest, patch.file);
    const text = readFileSync(path, "utf8");
    const count = text.split(patch.from).length - 1;
    if (count !== 1) throw new Error(`plugin copy: expected ${JSON.stringify(patch.from)} once in ${patch.file}, found ${String(count)}`);
    writeFileSync(path, text.replace(patch.from, patch.to(bridgeHome)));
  }
  const naming = filesUnder(dest)
    .filter((rel) => !isInert(rel))
    .flatMap((rel) => livePortMentions(rel, readFileSync(join(dest, rel), "utf8"), LIVE_BRIDGE_PORT).map((mention) => ({ file: rel, mention })));
  if (naming.length > 0) throw new Error(describeLiveMentions(naming));
  for (const rel of filesUnder(dest).filter((file) => !isInert(file))) {
    const lines = readFileSync(join(dest, rel), "utf8").split("\n");
    const safe = [join(bridgeHome, ".agentvox/run"), ...SAFE_SOCKET_SPELLINGS.filter(({ file }) => file === rel).map(({ text }) => text)];
    if (lines.some((line) => !/^\s*(?:\/\/|\/\*|\*|#)/.test(line) && (
      /(?:\$\{?HOME\}?|\$\{home\})\/\.agentvox(?:\/run)?/.test(line) ||
      safe.reduce((rest, spelling) => rest.replaceAll(spelling, ""), line).includes(".agentvox/run")
    ))) {
      throw new Error(`plugin copy: ${rel} still names a real-home socket path`);
    }
  }
}

/** A run-local Bash entry point that gives the checkout's vox the bridge's isolated home. */
export function writeVoxWrapper(runDir: string, checkout: string, bridgeHome: string): string {
  const dir = join(runDir, "vox-bin");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "vox");
  writeFileSync(path, `#!/bin/sh\nexport HOME=${shellQuote(bridgeHome)}\nexec ${shellQuote(join(checkout, "packages/server/bin/vox"))} "$@"\n`, { mode: 0o700 });
  return path;
}

/**
 * Checks a scratch session's debug log: Claude Code logs one "Read hooks.json for plugin <name>
 * (enabled=…)" line per copy of a plugin it finds, and only enabled copies register hooks. Exactly
 * one enabled `agentvox` copy may exist, the one under `pluginDir`, however often it was read. Returns the evidence lines; throws
 * when the installed plugin (or any other copy) is enabled, or when no copy was read at all.
 */
export function vetPluginCopies(debugLog: string, pluginDir: string): string[] {
  // Claude Code reads the plugins again when it reloads them (after the trust dialog, say), so one
  // copy can appear more than once; a copy counts as enabled if any read enabled it.
  const byPath = new Map<string, boolean>();
  for (const m of debugLog.matchAll(/Read hooks\.json for plugin (?:agentvox|vox) \((enabled=(?:true|false))[^)]*\): (\S+)/g)) {
    const path = m[2] ?? "";
    byPath.set(path, byPath.get(path) === true || m[1] === "enabled=true");
  }
  const copies = [...byPath].map(([path, enabled]) => ({ enabled, path }));
  const enabled = copies.filter((c) => c.enabled);
  const only = enabled[0];
  if (enabled.length !== 1 || only?.path.startsWith(`${pluginDir}/`) !== true) {
    throw new Error(`isolation: expected only the scratch copy of agentvox enabled, found ${JSON.stringify(copies)}`);
  }
  return [`debug log: agentvox enabled only at ${only.path}`, ...copies.filter((c) => !c.enabled).map((c) => `debug log: agentvox disabled at ${c.path}`)];
}

/**
 * Re-reads Claude Code's debug log, which lags the guard's own records, until `find` returns a
 * value or `timeoutMs` passes; then fails with `describeTimeout()`. A missing log counts as empty.
 */
async function pollDebugLog<T>(readLog: () => string, find: (log: string) => T | undefined, timeoutMs: number, pollMs: number, describeTimeout: () => string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let log = "";
    try {
      log = readLog();
    } catch {
      log = "";
    }
    const found = find(log);
    if (found !== undefined) return found;
    if (Date.now() >= deadline) throw new Error(describeTimeout());
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** Tuning for {@link awaitGuardHookLine}. */
export interface AwaitGuardHookOptions {
  /** How often the log is re-read. */
  readonly pollMs?: number;
  /** The whole pre-call stage's budget, named in the failure next to the time left, which can be tiny. */
  readonly stageBudgetMs?: number;
}

/**
 * Waits for Claude Code's debug log to show that the `SessionStart` hook running the guard
 * finished successfully, and returns that line. The guard records its own start the moment it runs, which is
 * before Claude Code logs the hook as finished, so a log read taken once the record exists can
 * still lack the line; this polls `readLog` until the line appears or `timeoutMs` passes, then
 * fails saying so.
 */
export async function awaitGuardHookLine(readLog: () => string, guardProgram: string, timeoutMs: number, options: AwaitGuardHookOptions = {}): Promise<string> {
  const budget = options.stageBudgetMs ?? timeoutMs;
  return pollDebugLog(
    readLog,
    (log) => log.split("\n").find((l) => /Hooks: SessionStart:\S+ \[.*\] finished with status 0/.test(l) && l.includes(guardProgram)),
    timeoutMs,
    options.pollMs ?? 100,
    () => `port guard: the debug log showed no finished SessionStart hook running the guard within the ${String(timeoutMs)} ms left of the ${String(budget)} ms pre-call budget`,
  );
}

/**
 * The shell snapshot Claude Code made for this session, which exists exactly when the session ran
 * a Bash call (the guard allowed one). Returns its path, or `null` when the guard log shows no
 * allowed Bash call and the debug log shows no snapshot either, so none is owed; a snapshot with no
 * allowed Bash call on record fails. When one was made, the debug log may not yet show the
 * snapshot line, so this polls for it until `timeoutMs` passes and then fails: a Bash session
 * whose snapshot cannot be found has not been proven, and must not pass as "no Bash call".
 */
export async function awaitShellSnapshot(readLog: () => string, guardLog: readonly GuardRecord[], timeoutMs: number, pollMs = 100): Promise<string | null> {
  const ranBash = guardLog.some((r) => r.event === "PreToolUse" && r.allow && r.tool === "Bash");
  if (!ranBash) {
    // A snapshot with no allowed Bash call on record means the guard log is missing a call that ran.
    let log = "";
    try {
      log = readLog();
    } catch {
      log = "";
    }
    if (/Creating snapshot at: \S+/.test(log)) throw new Error("session Bash: the debug log shows a shell snapshot, but the guard log holds no allowed Bash call, so a Bash call ran unguarded");
    return null;
  }
  return pollDebugLog(readLog, (log) => [...log.matchAll(/Creating snapshot at: (\S+)/g)].at(-1)?.[1], timeoutMs, pollMs, () => `session Bash: the guard allowed a Bash call but the debug log showed no "Creating snapshot at:" line within ${String(timeoutMs)} ms, so the shell snapshot could not be checked`);
}

/** What {@link proveAfterRun} reads from a finished session; injected so the proof can be tested without a terminal. */
export interface AfterRunSources {
  readonly readDebugLog: () => string;
  readonly readGuardLog: () => GuardRecord[];
  readonly sessionId: string;
  /** The `CLAUDE_ENV_FILE` the guard recorded at session start, or `null` when it recorded none. */
  readonly envFile: () => string | null;
  /** Runs a shell that sources the snapshot then the env file; returns its evidence line or throws. */
  readonly vetSnapshotShell: (snapshot: string, envFile: string) => Promise<string>;
  readonly timeoutMs: number;
}

/**
 * Proves after a run that every dispatched tool call passed the guard and, when the session ran
 * Bash, that its shell snapshot plus its environment file resolve `vox` to the checkout's on the
 * run's port. The debug log lags the guard's records, so the snapshot is awaited first and the
 * guard coverage is checked on the log read after that wait, when its dispatch lines are as
 * complete as they will get. Fails closed: a Bash session whose snapshot or environment file
 * cannot be checked is not proven.
 */
export async function proveAfterRun(src: AfterRunSources): Promise<string[]> {
  const snapshot = await awaitShellSnapshot(src.readDebugLog, src.readGuardLog(), src.timeoutMs);
  const evidence = vetGuardCoverage(src.readDebugLog(), src.readGuardLog(), src.sessionId);
  if (snapshot === null) {
    evidence.push("session Bash: the guard allowed no Bash call, so no shell snapshot is owed");
    return evidence;
  }
  const envFile = src.envFile();
  if (envFile === null) throw new Error("isolation: the session gave its SessionStart hook no CLAUDE_ENV_FILE, so its Bash environment cannot be checked");
  evidence.push(await src.vetSnapshotShell(snapshot, envFile));
  return evidence;
}

/**
 * Proves the guard was live for the whole session: it ran at `SessionStart` for this session, and
 * every tool call Claude Code dispatched (each `tool_dispatch_start` in the debug log) had passed
 * it first. A refused call is never dispatched, so refusals appear only in the guard log. Returns
 * the evidence; throws naming the first tool call the guard did not see.
 */
export function vetGuardCoverage(debugLog: string, guardLog: readonly GuardRecord[], sessionId: string): string[] {
  const started = guardLog.find((r) => r.event === "SessionStart" && r.sessionId === sessionId);
  if (started === undefined) throw new Error(`port guard: no SessionStart record for session ${sessionId}; the run's settings hooks did not load`);
  const allowed = new Set(guardLog.flatMap((r) => (r.event === "PreToolUse" && r.allow && r.toolUseId !== null ? [r.toolUseId] : [])));
  const dispatched = [...debugLog.matchAll(/tool_dispatch_start tool=(\S+) toolUseId=(\S+)/g)].map((m) => ({ tool: m[1] ?? "", id: m[2] ?? "" }));
  const unseen = dispatched.filter((d) => !allowed.has(d.id));
  if (unseen.length > 0) throw new Error(`port guard: ${unseen.map((d) => `${d.tool} ${d.id}`).join(", ")} ran without passing the guard`);
  const refused = guardLog.filter((r): r is Extract<GuardRecord, { event: "PreToolUse" }> => r.event === "PreToolUse" && !r.allow);
  const listed = refused.map((r) => `${r.tool} \`${r.input ?? "(no input)"}\`: ${r.reason ?? "no reason"}`);
  return [
    `port guard: loaded at session start, passed all ${String(dispatched.length)} dispatched tool calls, refused ${String(refused.length)}${listed.length > 0 ? `: ${listed.join(" | ")}` : ""}`,
  ];
}

/**
 * Proves, from the guard's `SessionStart` record, that the session runs under the kernel rule:
 * every port the guard tried from inside the session (the canary and the probe) was denied by the
 * kernel, not merely closed. Returns the evidence; throws naming any port that was not denied.
 */
export function vetKernelRule(started: Extract<GuardRecord, { event: "SessionStart" }>): string {
  const kernel = started.kernel;
  if (kernel.length === 0) throw new Error("isolation: the guard tried no port at session start, so nothing proves the kernel rule");
  const open = kernel.filter((k) => k.outcome !== "denied");
  if (open.length > 0) throw new Error(`isolation: the session is not under the kernel rule: ${open.map((k) => `port ${String(k.port)} ${k.outcome}`).join(", ")}`);
  return `kernel rule: from inside the session, ports ${kernel.map((k) => String(k.port)).join(", ")} were denied by the kernel`;
}

/**
 * What a freshly started session's screen shows: its prompt (`ready`), Claude Code's folder-trust
 * dialog (`trust`), or neither yet (`null`). The trust dialog has a `❯` of its own beside its
 * options, so it is recognized first and never taken for the prompt.
 */
export function classifyStartScreen(screen: string): "ready" | "trust" | null {
  if (/trust this folder|Quick safety check|trust the files/.test(screen)) return "trust";
  return /^❯/m.test(screen) ? "ready" : null;
}

/** Whether the trust dialog's selection (`❯`) is on its "Yes, I trust this folder" option. */
export function trustSelectionIsYes(screen: string): boolean {
  return /^\s*❯\s*(?:\d+\.\s*)?Yes\b/m.test(screen);
}

/** Which `say` path a run checks: the MCP tool alone, or `vox say` on the command line alone. */
export type SayPath = "mcp" | "cli";

/**
 * The MCP tool with which a shell session waits for spoken requests. `vox mcp` registers it only
 * when `VOX_SESSION` is set, so a scratch session on the current checkout never sees it; the denial
 * still covers a `--checkout` build from before that gate. Claude Code receives requests as
 * messages, so a scratch session never needs it.
 * Denied rather than left to prompt: a prompt nobody answers holds the call's replies back for as
 * long as the permission is held.
 *
 * @see https://code.claude.com/docs/en/permissions
 */
export const LISTEN_TOOL = "mcp__vox__listen";

/** The run's own settings for the scratch session; `guardCommand` is the hook's shell command. */
export function scratchSettings(opts: { readonly guardCommand: string; readonly allow: readonly string[]; readonly sayGateCommand?: string }): Record<string, unknown> {
  const guard = [{ type: "command", command: opts.guardCommand, timeout: 30 }];
  const sayGate =
    opts.sayGateCommand === undefined ? [] : [{ matcher: SAY_TOOL_MATCHER, hooks: [{ type: "command", command: opts.sayGateCommand, timeout: SAY_GATE_TIMEOUT_S }] }];
  return {
    enabledPlugins: { [INSTALLED_PLUGIN_ID]: false, [LEGACY_PLUGIN_ID]: false },
    // Auto memory would have the model write memory files into the user's own Claude Code config
    // (~/.claude/projects/<the session's folder>/memory/); the scratch session keeps none.
    autoMemoryEnabled: false,
    permissions: { allow: [...opts.allow], deny: [LISTEN_TOOL] },
    hooks: {
      SessionStart: [{ hooks: guard }],
      PreToolUse: [{ matcher: "*", hooks: guard }, ...sayGate],
    },
  };
}

/** The `say` MCP tool's name as Claude Code's hook matchers see it. */
const SAY_TOOL_MATCHER = "mcp__vox__say";

/** How long the say gate may hold a `say` (seconds); Claude Code's hook timeout, longer than the gate gives up. */
const SAY_GATE_TIMEOUT_S = 120;
const SAY_GATE_GIVE_UP_MS = 100_000;

/**
 * The scratch session's MCP servers: the checkout's `vox mcp` on the run's port, or none. `vox`
 * runs its Node programs with the `node` on its `PATH`, and uses the isolated bridge home. The
 * session's own `PATH` is hc's daemon's, which may have no Node, so the server's starts with it.
 */
export function scratchMcpConfig(checkout: string, port: number, say: SayPath, nodeDir: string, bridgeHome: string): Record<string, unknown> {
  return {
    mcpServers:
      say === "mcp"
        ? { vox: { command: join(checkout, "packages/server/bin/vox"), args: ["mcp"], env: { HOME: bridgeHome, VOX_PORT: String(port), PATH: `${nodeDir}:/usr/bin:/bin` } } }
        : {},
  };
}

/**
 * The scratch session's command inside its terminal: every `CLAUDE*` variable unset, then
 * `claude` with `claudeArgs` under the kernel rule as an agent session, which also denies
 * `extraPorts` (the probe port) and Unix sockets in `extraSocketDirs` (the probe socket's folder).
 * The wrapper's escape hatches are unset first: hc's daemon environment must not be able to run
 * the session without the rule (`VOX_TEST_NO_SANDBOX`) or claim a rule it does not have
 * (`VOX_TEST_SANDBOXED`, which would skip applying the extra ports).
 */
export function scratchCommand(opts: {
  /** The same say path that determines whether the port guard forbids CLI fallback. */
  readonly say: SayPath;
  readonly port: number;
  readonly extraPorts: readonly number[];
  readonly extraSocketDirs: readonly string[];
  readonly claudeArgs: readonly string[];
  readonly guardHome: string;
}): string[] {
  return [
    "/bin/sh",
    "-c",
    SCRUB_SESSION_ENV,
    "sh",
    "env",
    "-u",
    "VOX_TEST_NO_SANDBOX",
    "-u",
    "VOX_TEST_SANDBOXED",
    `VOX_TEST_GUARD_EXTRA_PORTS=${opts.extraPorts.map(String).join(",")}`,
    "VOX_TEST_GUARD_AGENT_SESSION=1",
    `VOX_TEST_GUARD_EXTRA_SOCKET_DIRS=${opts.extraSocketDirs.join(",")}`,
    // Set after the CLAUDE* scrub, which would otherwise drop it; the settings say the same.
    "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1",
    // MCP-only scenarios forbid the CLI fallback, so their reply schema must be available on
    // the first turn. Other scenarios keep the caller's tool-search setting and the normal default.
    // @see https://code.claude.com/docs/en/mcp#scale-with-mcp-tool-search
    ...(opts.say === "mcp" ? ["ENABLE_TOOL_SEARCH=false"] : []),
    `VOX_PORT=${String(opts.port)}`,
    `HOME=${opts.guardHome}`,
    "/bin/bash",
    SANDBOX_WRAPPER,
    "claude",
    ...opts.claudeArgs,
  ];
}

/** What the wrapper prints when it cannot apply the rule; the session then never starts. */
const SANDBOX_REFUSED = /test-sandboxed: REFUSING[^\n]*/;

/** `value` quoted for a POSIX shell. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Options for {@link ScratchSession.start}. */
export interface ScratchSessionOptions {
  /** The checkout whose plugin, `vox mcp` and `vox` the session uses. */
  readonly checkout: string;
  /** The session's working directory: a folder of the run's own, outside the user's projects. */
  readonly cwd: string;
  readonly port: number;
  /** Ports beside 7331 no tool call may name: the run's probe listener. */
  readonly guardedPorts: readonly number[];
  /** Folders whose Unix sockets the session's kernel rule denies beside the user's own: the run's probe socket's. */
  readonly guardedSocketDirs: readonly string[];
  /** The run's directory: the plugin copy, settings, guard log and debug log go here. */
  readonly runDir: string;
  /** The test bridge's private home, shared with its terminal callers. */
  readonly bridgeHome: string;
  /** The user's home, whose sockets the outer kernel guard must protect. */
  readonly guardHome: string;
  /** Tools the session may use without a prompt, e.g. `Bash(git branch:*)`. */
  readonly allowedTools: readonly string[];
  readonly say: SayPath;
  /**
   * Hold every `say` tool call until {@link ScratchSession.releaseSay}, so the turn that would
   * answer stays open however the model runs its other commands.
   */
  readonly holdSay?: boolean;
  /** Enables the scenario-only conversation delivery probe in the disposable plugin copy. */
  readonly settledDelivery?: boolean;
  /** The session's model; a fast one by default, since the loop tests the bridge, not Claude. */
  readonly model?: string;
  /**
   * Learns the terminal (first the name this run gives it, then the id hc returned) and the
   * session's id at once, so teardown, or the run that cleans up after this one dies, can end it
   * even if start-up fails later.
   */
  readonly onTerminal: (terminal: { readonly name: string; readonly id: string | null }, sessionId: string) => void;
}

/** A running scratch session. */
export class ScratchSession {
  readonly sessionId: string;
  readonly terminal: string;
  readonly pluginDir: string;
  readonly debugFile: string;
  readonly guardLog: string;
  readonly checkout: string;
  readonly port: number;
  /** The isolated bridge home and the Bash entry point that supplies it. */
  readonly bridgeHome: string;
  readonly voxWrapper: string;
  /** The file whose existence releases a held `say`; null when the run holds none. */
  private readonly sayRelease: string | null;

  private constructor(init: { sessionId: string; terminal: string; pluginDir: string; debugFile: string; guardLog: string; checkout: string; port: number; bridgeHome: string; voxWrapper: string; sayRelease: string | null }) {
    this.sayRelease = init.sayRelease;
    this.sessionId = init.sessionId;
    this.terminal = init.terminal;
    this.pluginDir = init.pluginDir;
    this.debugFile = init.debugFile;
    this.guardLog = init.guardLog;
    this.checkout = init.checkout;
    this.port = init.port;
    this.bridgeHome = init.bridgeHome;
    this.voxWrapper = init.voxWrapper;
  }

  /** Lets a held `say` through, and every later one: the gate stays open. A no-op when the run holds none. */
  releaseSay(): void {
    if (this.sayRelease !== null) writeFileSync(this.sayRelease, "released\n");
  }

  /** Whether a say reached the gate while it was still closed. */
  isSayWaiting(): boolean {
    return this.sayRelease !== null && !existsSync(this.sayRelease) && existsSync(`${this.sayRelease}.waiting`);
  }

  static async start(opts: ScratchSessionOptions): Promise<ScratchSession> {
    const sessionId = randomUUID();
    const pluginDir = join(opts.runDir, "plugin-vox");
    copyPluginForPort(opts.checkout, pluginDir, opts.port, opts.bridgeHome);
    if (opts.settledDelivery === true) {
      const register = join(pluginDir, "hooks/register.tsx");
      copyFileSync(join(dirname(fileURLToPath(import.meta.url)), "settled-probe.ts"), join(pluginDir, "hooks/settled-probe.ts"));
      writeFileSync(register, patchScratchPlugin(readFileSync(register, "utf8"), opts.runDir));
    }
    const voxWrapper = writeVoxWrapper(opts.runDir, opts.checkout, opts.bridgeHome);
    const guardLog = join(opts.runDir, "port-guard.jsonl");
    const guardConfig: GuardConfig = {
      runPort: opts.port,
      guardedPorts: [LIVE_BRIDGE_PORT, ...opts.guardedPorts],
      forbidVoxCli: opts.say === "mcp",
      voxBinDir: dirname(voxWrapper),
      nodeDir: dirname(process.execPath),
      log: guardLog,
      kernelProbePorts: [SANDBOX_CANARY_PORT, ...opts.guardedPorts],
      writableDirs: [opts.cwd],
    };
    const guardConfigFile = join(opts.runDir, "port-guard.json");
    writeFileSync(guardConfigFile, JSON.stringify(guardConfig));
    const settingsFile = join(opts.runDir, "settings.json");
    const guardCommand = [process.execPath, GUARD_PROGRAM, guardConfigFile].map(shellQuote).join(" ");
    const sayRelease = opts.holdSay === true ? join(opts.runDir, "say-gate.release") : null;
    const sayGateCommand = sayRelease === null ? undefined : [process.execPath, SAY_GATE_PROGRAM, sayRelease, String(SAY_GATE_GIVE_UP_MS)].map(shellQuote).join(" ");
    writeFileSync(settingsFile, JSON.stringify(scratchSettings({ guardCommand, allow: opts.allowedTools, ...(sayGateCommand === undefined ? {} : { sayGateCommand }) })));
    const mcpConfig = join(opts.runDir, "mcp.json");
    writeFileSync(mcpConfig, JSON.stringify(scratchMcpConfig(opts.checkout, opts.port, opts.say, dirname(process.execPath), opts.bridgeHome)));
    const debugFile = join(opts.runDir, "claude-debug.log");
    const claudeArgs = [
      "--session-id",
      sessionId,
      "--setting-sources",
      "",
      "--settings",
      settingsFile,
      "--plugin-dir",
      pluginDir,
      "--strict-mcp-config",
      "--mcp-config",
      mcpConfig,
      "--debug-file",
      debugFile,
      "--model",
      opts.model ?? "sonnet",
      // Prompts behave as a user's default session does; the settings allow what the scenario needs.
      "--permission-mode",
      "default",
    ];
    const argv = scratchCommand({ say: opts.say, port: opts.port, extraPorts: opts.guardedPorts, extraSocketDirs: opts.guardedSocketDirs, claudeArgs, guardHome: opts.guardHome });
    const name = `vox-e2e-${sessionId.slice(0, 8)}`;
    // Recorded by name first: if hc started the terminal but its reply is unreadable, teardown
    // still ends it by the name this run gave it.
    opts.onTerminal({ name, id: null }, sessionId);
    const out = await exec("hc", ["run", "--bg", "--json", "--no-notify", "--name", name, "--cwd", opts.cwd, ...argv]);
    let terminal = name;
    try {
      terminal = (JSON.parse(out) as { address?: string }).address ?? name;
    } catch {
      terminal = name;
    }
    opts.onTerminal({ name, id: terminal }, sessionId);
    return new ScratchSession({ sessionId, terminal, pluginDir, debugFile, guardLog, checkout: opts.checkout, port: opts.port, bridgeHome: opts.bridgeHome, voxWrapper, sayRelease });
  }

  /** The terminal's screen and history, as `hc read` prints it. */
  read(): Promise<string> {
    return exec("hc", ["read", this.terminal]);
  }

  /**
   * Types `text` into the session's prompt and submits it, as the user at the keyboard would: a
   * turn of the user's own, not a spoken request. The harness (never the session) calls `hc`.
   */
  async type(text: string): Promise<void> {
    await exec("hc", ["send", this.terminal, text]);
  }

  /**
   * Presses `keys` in the session's terminal (`hc keys` names: `enter`, `down`, …), as the user at
   * the screen would; a scenario answers Claude Code's own permission dialog this way.
   */
  async pressKeys(...keys: string[]): Promise<void> {
    await exec("hc", ["keys", this.terminal, ...keys]);
  }

  /** Waits until the terminal's screen matches `pattern`, failing with `what` after `timeoutMs`. */
  async waitForScreen(what: string, pattern: { test(screen: string): boolean }, timeoutMs = 60_000, signal?: AbortSignal): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      const screen = await this.read().catch(() => "");
      if (pattern.test(screen)) return screen;
      if (Date.now() > deadline) throw new Error(`scratch session: timed out waiting for ${what}\n--- screen ---\n${screen.slice(-3000)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  /**
   * Waits for the session's prompt, answering the folder-trust dialog for the run's own folder on
   * the way. Trusting it writes only that folder's project entry, which teardown purges.
   */
  async waitUntilReady(timeoutMs: number): Promise<string[]> {
    const notes: string[] = [];
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const screen = await this.waitForScreen("the scratch session's prompt", { test: (s: string) => classifyStartScreen(s) !== null || SANDBOX_REFUSED.test(s) }, Math.max(1000, deadline - Date.now()));
      const refused = SANDBOX_REFUSED.exec(screen);
      if (refused !== null) throw new Error(`scratch session: not started, since the kernel rule could not be applied in its terminal: ${refused[0]}`);
      if (classifyStartScreen(screen) === "ready") return notes;
      if (trustSelectionIsYes(screen)) {
        await exec("hc", ["keys", this.terminal, "enter"]);
        notes.push("trusted the run's own folder at the trust dialog");
        await this.waitForScreen("the trust dialog to close", { test: (s: string) => classifyStartScreen(s.split("\n").slice(-30).join("\n")) !== "trust" }, 15_000);
      } else {
        await exec("hc", ["keys", this.terminal, "down"]);
        await new Promise((r) => setTimeout(r, 300));
      }
      if (Date.now() > deadline) throw new Error("scratch session: the trust dialog did not close");
    }
  }

  /**
   * Proves, before the call, that the session reaches only the run's bridge: the plugin copy names
   * the run's port, the debug log loaded only that copy of vox, the guard ran at session start,
   * and the session's Bash resolves `vox` to the run's wrapper and has `VOX_PORT` set to the run's
   * port. Returns the evidence lines.
   */
  async proveBeforeCall(timeoutMs = 20_000): Promise<string[]> {
    const evidence: string[] = [];
    for (const patch of PORT_PATCHES) {
      const text = readFileSync(join(this.pluginDir, patch.file), "utf8");
      if (!text.includes(patch.to(this.port))) throw new Error(`isolation: ${patch.file} in the plugin copy does not name port ${String(this.port)}`);
      evidence.push(`${patch.file}: ${patch.to(this.port)}`);
    }
    for (const patch of SOCKET_PATCHES) {
      const text = readFileSync(join(this.pluginDir, patch.file), "utf8");
      if (!text.includes(patch.to(this.bridgeHome))) throw new Error(`isolation: ${patch.file} in the plugin copy does not name the run's socket`);
      evidence.push(`${patch.file}: uses the run's bridge home`);
    }
    evidence.push(`plugin copy: no runtime file names ${String(LIVE_BRIDGE_PORT)}`);

    const deadline = Date.now() + timeoutMs;
    let started = this.#sessionStart();
    while (started === undefined) {
      if (Date.now() > deadline) throw new Error("port guard: it never ran at session start, so the run's settings hooks are not loaded");
      await new Promise((r) => setTimeout(r, 250));
      started = this.#sessionStart();
    }
    await awaitGuardHookLine(() => readFileSync(this.debugFile, "utf8"), GUARD_PROGRAM, Math.max(0, deadline - Date.now()), { stageBudgetMs: timeoutMs });
    // Read after the session-start wait: plugin loading is logged before the hooks run, so the log is complete by now.
    evidence.push(...vetPluginCopies(readFileSync(this.debugFile, "utf8"), this.pluginDir));
    evidence.push(`debug log: SessionStart ran the guard (${GUARD_PROGRAM})`);
    if (started.voxPort !== String(this.port)) throw new Error(`isolation: the session's VOX_PORT is ${String(started.voxPort)}, not ${String(this.port)}`);
    if (started.envFile === null) throw new Error("isolation: the session gave its SessionStart hook no CLAUDE_ENV_FILE, so its Bash environment cannot be set");
    evidence.push(`port guard: ran at session start (session ${this.sessionId}), VOX_PORT=${started.voxPort}`);
    evidence.push(vetKernelRule(started));
    // Claude Code makes its shell snapshot at the first Bash call, from a login shell's PATH; a
    // login shell then the session's environment file is what that call will see.
    evidence.push(await this.#vetBash("/bin/zsh", ["-lc", 'source "$1"; command -v vox; printf "%s\\n" "$VOX_PORT"', "zsh", started.envFile], "a login shell"));
    return evidence;
  }

  /** The guard's record of this session's start, once it has one. */
  #sessionStart(): Extract<GuardRecord, { event: "SessionStart" }> | undefined {
    return readGuardLog(this.guardLog).find((r): r is Extract<GuardRecord, { event: "SessionStart" }> => r.event === "SessionStart" && r.sessionId === this.sessionId);
  }

  /** Runs a shell that prints which `vox` it finds and its `VOX_PORT`; fails unless they are the run's. */
  async #vetBash(shell: string, args: readonly string[], what: string): Promise<string> {
    const [vox, voxPort] = (await exec(shell, args, { env: { HOME: process.env["HOME"] ?? "", USER: process.env["USER"] ?? "", PATH: "/usr/bin:/bin" } })).trim().split("\n").slice(-2);
    const expected = this.voxWrapper;
    if (vox !== expected) throw new Error(`isolation: the session's Bash (${what}) runs ${String(vox)} for vox, not ${expected}`);
    if (voxPort !== String(this.port)) throw new Error(`isolation: the session's Bash (${what}) has VOX_PORT=${String(voxPort)}`);
    return `session Bash (${what}, then its environment file): vox is ${expected}, VOX_PORT=${String(this.port)}`;
  }

  /**
   * Proves after the run, while the session is still up, that every tool call it made went
   * through the guard and, if it ran Bash, that its real shell snapshot plus its environment file
   * resolve `vox` to the checkout's on the run's port.
   */
  async proveAfterRun(timeoutMs = 10_000): Promise<string[]> {
    return proveAfterRun({
      readDebugLog: () => readFileSync(this.debugFile, "utf8"),
      readGuardLog: () => readGuardLog(this.guardLog),
      sessionId: this.sessionId,
      envFile: () => this.#sessionStart()?.envFile ?? null,
      vetSnapshotShell: (snapshot, envFile) =>
        this.#vetBash("/bin/zsh", ["-c", 'source "$1" >/dev/null 2>&1; source "$2"; command -v vox; printf "%s\\n" "$VOX_PORT"', "zsh", snapshot, envFile], "its shell snapshot"),
      timeoutMs,
    });
  }

  /** The guard's decisions so far. */
  guardRecords(): GuardRecord[] {
    return readGuardLog(this.guardLog);
  }

  /** Ends the session's terminal by its id and removes it. */
  async stop(): Promise<void> {
    await stopTerminal(this.terminal);
  }
}

/** Ends terminal `id` (one this run started) and removes it; used when start-up failed midway. */
export async function stopTerminal(id: string): Promise<void> {
  await exec("hc", ["kill", id]).catch(() => "");
  await exec("hc", ["rm", id]).catch(() => "");
}
