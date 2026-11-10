/**
 * The scratch Claude Code session a loop run talks to: a real interactive `claude` in an hc
 * terminal, working in the run's own directory, that can reach only the run's own bridge.
 *
 * What keeps it to the run's bridge, each proved before the call ({@link ScratchSession.proveBeforeCall}):
 *  - **No settings files at all** (`--setting-sources ""`): none of the user's, nor any checkout's
 *    project or local settings, so no hooks, allow rules or enabled plugins load but the run's own.
 *  - **The run's own settings** (`--settings <file>`, from {@link scratchSettings}): the installed
 *    `vox` plugin switched off by name, only the allow rules the scenario names, and the
 *    {@link ./port-guard.ts port guard} on `SessionStart` and every `PreToolUse`. The guard refuses
 *    any tool call naming port 7331, so the session cannot reach the live bridge whatever it
 *    decides to try. Its log proves it loaded before the call and saw every tool call after it.
 *  - **A plugin copy** of the checkout's with its bridge port patched to the run's port. Every
 *    runtime file of the copy is scanned for 7331, so a new hard-coded port fails the run.
 *  - **One MCP server or none** (`--strict-mcp-config`): the checkout's `vox mcp` on the run's port
 *    when the scenario checks the `say` tool, and none when it checks `vox say` on the command line.
 *  - **The checkout's `vox`** first on the Bash `PATH`, with `VOX_PORT` set, through the guard's
 *    `SessionStart` (Claude Code's shell snapshot rebuilds `PATH` from a login shell, so an entry
 *    passed in the process environment alone would not survive).
 *
 * The terminal is ended by the id `hc run` returned for it, never by a pattern.
 */
import { randomUUID } from "node:crypto";
import { cpSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { exec } from "./system.js";
import { LIVE_BRIDGE_PORT } from "./bridge.js";
import { readGuardLog, type GuardConfig, type GuardRecord } from "./port-guard.js";

/** The installed plugin's id in a user's settings, switched off for the scratch session. */
const INSTALLED_PLUGIN_ID = "vox@agentvox";

/** The guard hook program: this directory's `port-guard.ts`, run by Node directly. */
const GUARD_PROGRAM = join(dirname(fileURLToPath(import.meta.url)), "port-guard.ts");

/**
 * Unsets every `CLAUDE*` variable, then runs its arguments. hc starts a terminal with its own
 * daemon's environment, not the caller's, so the names to drop are only known inside the
 * terminal. A daemon started from a Claude Code session carries that session's markers (its
 * messaging socket, session id, "child session"); with them the scratch session would pose as
 * that one and could not be bound.
 */
const SCRUB_CLAUDE_ENV = 'for v in $(env | sed -n "s/^\\(CLAUDE[A-Za-z0-9_]*\\)=.*/\\1/p"); do unset "$v"; done; exec "$@"';

/** One patch to the scratch plugin: a file, the text it must hold exactly once, and its replacement. */
interface PortPatch {
  readonly file: string;
  readonly from: string;
  readonly to: (port: number) => string;
}

/** Where the plugin names the bridge's port: the hooks' origin and the band's port constant. */
const PORT_PATCHES: readonly PortPatch[] = [
  { file: "scripts/bridge-hook.sh", from: `ORIGIN="http://127.0.0.1:${String(LIVE_BRIDGE_PORT)}"`, to: (p) => `ORIGIN="http://127.0.0.1:${String(p)}"` },
  { file: "hooks/surface.ts", from: `export const BRIDGE_PORT = ${String(LIVE_BRIDGE_PORT)};`, to: (p) => `export const BRIDGE_PORT = ${String(p)};` },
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
const KNOWN_DEFAULTS: readonly { readonly file: string; readonly line: string; readonly why: string }[] = [
  { file: "scripts/start-bridge.sh", line: "case $1 in '' | *[!0-9]*) echo 7331; return ;; esac", why: "the default when VOX_PORT is unset; the session's VOX_PORT is the run's port" },
  { file: "scripts/start-bridge.sh", line: "echo 7331", why: "the default when VOX_PORT is out of range; the session's VOX_PORT is the run's port" },
];

/** The lines of one plugin file that name `port` and are neither a comment nor a known default. */
export function livePortMentions(rel: string, text: string, port: number): string[] {
  const needle = String(port);
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes(needle))
    .filter((line) => !/^(?:\/\/|\/\*|\*|#(?!!))/.test(line))
    .filter((line) => !KNOWN_DEFAULTS.some((d) => d.file === rel && d.line === line));
}

/** Every file under `dir`, relative to it. */
function filesUnder(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path, base) : [relative(base, path)];
  });
}

/**
 * Copies the checkout's plugin into `dest` with its bridge port patched to `port`, then refuses
 * the copy if any runtime file still names 7331.
 */
export function copyPluginForPort(checkout: string, dest: string, port: number): void {
  cpSync(join(checkout, "agent-plugins/vox"), dest, {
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
  const naming = filesUnder(dest)
    .filter((rel) => !isInert(rel))
    .flatMap((rel) => livePortMentions(rel, readFileSync(join(dest, rel), "utf8"), LIVE_BRIDGE_PORT).map((line) => `${rel}: ${line}`));
  if (naming.length > 0) throw new Error(`plugin copy: still names ${String(LIVE_BRIDGE_PORT)}: ${naming.join("; ")}`);
}

/**
 * Checks a scratch session's debug log: Claude Code logs one "Read hooks.json for plugin <name>
 * (enabled=…)" line per copy of a plugin it finds, and only enabled copies register hooks. Exactly
 * one enabled `vox` copy may exist, the one under `pluginDir`, however often it was read. Returns the evidence lines; throws
 * when the installed plugin (or any other copy) is enabled, or when no copy was read at all.
 */
export function vetPluginCopies(debugLog: string, pluginDir: string): string[] {
  // Claude Code reads the plugins again when it reloads them (after the trust dialog, say), so one
  // copy can appear more than once; a copy counts as enabled if any read enabled it.
  const byPath = new Map<string, boolean>();
  for (const m of debugLog.matchAll(/Read hooks\.json for plugin vox \((enabled=(?:true|false))[^)]*\): (\S+)/g)) {
    const path = m[2] ?? "";
    byPath.set(path, byPath.get(path) === true || m[1] === "enabled=true");
  }
  const copies = [...byPath].map(([path, enabled]) => ({ enabled, path }));
  const enabled = copies.filter((c) => c.enabled);
  const only = enabled[0];
  if (enabled.length !== 1 || only?.path.startsWith(`${pluginDir}/`) !== true) {
    throw new Error(`isolation: expected only the scratch copy of vox enabled, found ${JSON.stringify(copies)}`);
  }
  return [`debug log: vox enabled only at ${only.path}`, ...copies.filter((c) => !c.enabled).map((c) => `debug log: vox disabled at ${c.path}`)];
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
  const refused = guardLog.filter((r) => r.event === "PreToolUse" && !r.allow).length;
  return [`port guard: loaded at session start, passed all ${String(dispatched.length)} dispatched tool calls, refused ${String(refused)}`];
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

/** The run's own settings for the scratch session; `guardCommand` is the hook's shell command. */
export function scratchSettings(opts: { readonly guardCommand: string; readonly allow: readonly string[] }): Record<string, unknown> {
  const guard = [{ type: "command", command: opts.guardCommand, timeout: 30 }];
  return {
    enabledPlugins: { [INSTALLED_PLUGIN_ID]: false },
    permissions: { allow: [...opts.allow] },
    hooks: {
      SessionStart: [{ hooks: guard }],
      PreToolUse: [{ matcher: "*", hooks: guard }],
    },
  };
}

/**
 * The scratch session's MCP servers: the checkout's `vox mcp` on the run's port, or none. `vox`
 * runs its Node programs with the `node` on its `PATH`, and the session's own `PATH` is hc's
 * daemon's, which may have none, so the server's `PATH` starts with `nodeDir`.
 */
export function scratchMcpConfig(checkout: string, port: number, say: SayPath, nodeDir: string): Record<string, unknown> {
  return {
    mcpServers:
      say === "mcp"
        ? { vox: { command: join(checkout, "packages/server/bin/vox"), args: ["mcp"], env: { VOX_PORT: String(port), PATH: `${nodeDir}:/usr/bin:/bin` } } }
        : {},
  };
}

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
  /** The run's directory: the plugin copy, settings, guard log and debug log go here. */
  readonly runDir: string;
  /** Tools the session may use without a prompt, e.g. `Bash(git branch:*)`. */
  readonly allowedTools: readonly string[];
  readonly say: SayPath;
  /** The session's model; a fast one by default, since the loop tests the bridge, not Claude. */
  readonly model?: string;
  /** Learns the terminal at once, so teardown can end it even if start-up fails later. */
  readonly onTerminal: (id: string) => void;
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

  private constructor(init: { sessionId: string; terminal: string; pluginDir: string; debugFile: string; guardLog: string; checkout: string; port: number }) {
    this.sessionId = init.sessionId;
    this.terminal = init.terminal;
    this.pluginDir = init.pluginDir;
    this.debugFile = init.debugFile;
    this.guardLog = init.guardLog;
    this.checkout = init.checkout;
    this.port = init.port;
  }

  static async start(opts: ScratchSessionOptions): Promise<ScratchSession> {
    const sessionId = randomUUID();
    const pluginDir = join(opts.runDir, "plugin-vox");
    copyPluginForPort(opts.checkout, pluginDir, opts.port);
    const guardLog = join(opts.runDir, "port-guard.jsonl");
    const guardConfig: GuardConfig = {
      runPort: opts.port,
      guardedPorts: [LIVE_BRIDGE_PORT, ...opts.guardedPorts],
      forbidVoxCli: opts.say === "mcp",
      voxBinDir: join(opts.checkout, "packages/server/bin"),
      nodeDir: dirname(process.execPath),
      log: guardLog,
    };
    const guardConfigFile = join(opts.runDir, "port-guard.json");
    writeFileSync(guardConfigFile, JSON.stringify(guardConfig));
    const settingsFile = join(opts.runDir, "settings.json");
    const guardCommand = [process.execPath, GUARD_PROGRAM, guardConfigFile].map(shellQuote).join(" ");
    writeFileSync(settingsFile, JSON.stringify(scratchSettings({ guardCommand, allow: opts.allowedTools })));
    const mcpConfig = join(opts.runDir, "mcp.json");
    writeFileSync(mcpConfig, JSON.stringify(scratchMcpConfig(opts.checkout, opts.port, opts.say, dirname(process.execPath))));
    const debugFile = join(opts.runDir, "claude-debug.log");
    const argv = [
      "/bin/sh",
      "-c",
      SCRUB_CLAUDE_ENV,
      "sh",
      "env",
      `VOX_PORT=${String(opts.port)}`,
      "claude",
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
    const name = `vox-e2e-${sessionId.slice(0, 8)}`;
    // Recorded by name first: if hc started the terminal but its reply is unreadable, teardown
    // still ends it by the name this run gave it.
    opts.onTerminal(name);
    const out = await exec("hc", ["run", "--bg", "--json", "--no-notify", "--name", name, "--cwd", opts.cwd, ...argv]);
    let terminal = name;
    try {
      terminal = (JSON.parse(out) as { address?: string }).address ?? name;
    } catch {
      terminal = name;
    }
    opts.onTerminal(terminal);
    return new ScratchSession({ sessionId, terminal, pluginDir, debugFile, guardLog, checkout: opts.checkout, port: opts.port });
  }

  /** The terminal's screen and history, as `hc read` prints it. */
  read(): Promise<string> {
    return exec("hc", ["read", this.terminal]);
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
      const screen = await this.waitForScreen("the scratch session's prompt", { test: (s: string) => classifyStartScreen(s) !== null }, Math.max(1000, deadline - Date.now()));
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
   * and the session's Bash resolves `vox` to the checkout's and has `VOX_PORT` set to the run's
   * port. Returns the evidence lines.
   */
  async proveBeforeCall(timeoutMs = 20_000): Promise<string[]> {
    const evidence: string[] = [];
    for (const patch of PORT_PATCHES) {
      const text = readFileSync(join(this.pluginDir, patch.file), "utf8");
      if (!text.includes(patch.to(this.port))) throw new Error(`isolation: ${patch.file} in the plugin copy does not name port ${String(this.port)}`);
      evidence.push(`${patch.file}: ${patch.to(this.port)}`);
    }
    evidence.push(`plugin copy: no runtime file names ${String(LIVE_BRIDGE_PORT)}`);
    evidence.push(...vetPluginCopies(readFileSync(this.debugFile, "utf8"), this.pluginDir));

    const deadline = Date.now() + timeoutMs;
    let started = this.#sessionStart();
    while (started === undefined) {
      if (Date.now() > deadline) throw new Error("port guard: it never ran at session start, so the run's settings hooks are not loaded");
      await new Promise((r) => setTimeout(r, 250));
      started = this.#sessionStart();
    }
    const hookLine = readFileSync(this.debugFile, "utf8")
      .split("\n")
      .find((line) => /Hooks: SessionStart:\S+ \[/.test(line) && line.includes(GUARD_PROGRAM));
    if (hookLine === undefined) throw new Error("port guard: the debug log shows no SessionStart hook running the guard");
    evidence.push(`debug log: SessionStart ran the guard (${GUARD_PROGRAM})`);
    if (started.voxPort !== String(this.port)) throw new Error(`isolation: the session's VOX_PORT is ${String(started.voxPort)}, not ${String(this.port)}`);
    if (started.envFile === null) throw new Error("isolation: the session gave its SessionStart hook no CLAUDE_ENV_FILE, so its Bash environment cannot be set");
    evidence.push(`port guard: ran at session start (session ${this.sessionId}), VOX_PORT=${started.voxPort}`);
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
    const expected = join(this.checkout, "packages/server/bin/vox");
    if (vox !== expected) throw new Error(`isolation: the session's Bash (${what}) runs ${String(vox)} for vox, not ${expected}`);
    if (voxPort !== String(this.port)) throw new Error(`isolation: the session's Bash (${what}) has VOX_PORT=${String(voxPort)}`);
    return `session Bash (${what}, then its environment file): vox is ${expected}, VOX_PORT=${String(this.port)}`;
  }

  /**
   * Proves after the run, while the session is still up, that every tool call it made went
   * through the guard and, if it ran Bash, that its real shell snapshot plus its environment file
   * resolve `vox` to the checkout's on the run's port.
   */
  async proveAfterRun(): Promise<string[]> {
    const debugLog = readFileSync(this.debugFile, "utf8");
    const evidence = vetGuardCoverage(debugLog, readGuardLog(this.guardLog), this.sessionId);
    const snapshot = [...debugLog.matchAll(/Creating snapshot at: (\S+)/g)].at(-1)?.[1];
    const envFile = this.#sessionStart()?.envFile ?? null;
    if (snapshot === undefined || envFile === null) {
      evidence.push("session Bash: no shell snapshot was made (no Bash call), nothing more to check");
    } else {
      evidence.push(
        await this.#vetBash("/bin/zsh", ["-c", 'source "$1" >/dev/null 2>&1; source "$2"; command -v vox; printf "%s\\n" "$VOX_PORT"', "zsh", snapshot, envFile], "its shell snapshot"),
      );
    }
    return evidence;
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
