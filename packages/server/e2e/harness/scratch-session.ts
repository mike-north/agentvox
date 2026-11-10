/**
 * The scratch Claude Code session a loop run talks to: a real interactive `claude` in an hc
 * terminal, in the checkout under test, that can reach only the run's own bridge.
 *
 * Isolation, each proved before the run uses the session ({@link ScratchSession.proveIsolated}):
 *  - No user settings (`--setting-sources project,local`), so none of the user's hooks,
 *    permissions or enabled plugins load; the installed `vox` plugin is also switched off by name.
 *  - The plugin is a scratch copy of the checkout's, with its bridge port patched to the run's port
 *    in its two places. A pattern that does not match exactly once fails the run, so a moved
 *    constant cannot leave the copy talking to the live bridge.
 *  - The only MCP server is the checkout's `vox mcp` with `VOX_PORT` set to the run's port
 *    (`--strict-mcp-config`), so the user's own `vox` server is not loaded.
 *
 * The terminal is ended by the id `hc run` returned for it, never by name or pattern.
 */
import { randomUUID } from "node:crypto";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "./system.js";
import { LIVE_BRIDGE_PORT } from "./bridge.js";

/** The installed plugin's id in a user's settings, switched off for the scratch session. */
const INSTALLED_PLUGIN_ID = "vox@agentvox";

/** Environment variables Claude Code sets for its own sessions and their children. */
const CLAUDE_ENV_PREFIX = "CLAUDE";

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

/** Copies the checkout's plugin into `dest` with its bridge port patched to `port`. */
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
    const patched = text.replace(patch.from, patch.to(port));
    if (patched.includes(String(LIVE_BRIDGE_PORT))) throw new Error(`plugin copy: ${patch.file} still names ${String(LIVE_BRIDGE_PORT)}`);
    writeFileSync(path, patched);
  }
}

/**
 * Checks a scratch session's debug log: Claude Code logs one "Read hooks.json for plugin <name>
 * (enabled=…)" line per copy of a plugin it finds, and only enabled copies register hooks. Exactly
 * one enabled `vox` copy may exist, the one under `pluginDir`. Returns the evidence lines; throws
 * when the installed plugin (or any other copy) is enabled, or when no copy was read at all.
 */
export function vetPluginCopies(debugLog: string, pluginDir: string): string[] {
  const copies = [...debugLog.matchAll(/Read hooks\.json for plugin vox \((enabled=(?:true|false))[^)]*\): (\S+)/g)].map((m) => ({
    enabled: m[1] === "enabled=true",
    path: m[2] ?? "",
  }));
  const enabled = copies.filter((c) => c.enabled);
  const only = enabled[0];
  if (enabled.length !== 1 || only?.path.startsWith(`${pluginDir}/`) !== true) {
    throw new Error(`isolation: expected only the scratch copy of vox enabled, found ${JSON.stringify(copies)}`);
  }
  return [`debug log: vox enabled only at ${only.path}`, ...copies.filter((c) => !c.enabled).map((c) => `debug log: vox disabled at ${c.path}`)];
}

/**
 * What a freshly started session's screen shows: its prompt (`ready`), Claude Code's folder-trust
 * dialog (`trust`, which the loop never answers: accepting writes to the user's own Claude
 * config), or neither yet (`null`). The trust dialog has a `❯` of its own beside "No, exit", so it
 * is recognized first and never taken for the prompt.
 */
export function classifyStartScreen(screen: string): "ready" | "trust" | null {
  if (/trust this folder|Quick safety check|trust the files/.test(screen)) return "trust";
  return /^❯/m.test(screen) ? "ready" : null;
}

/** Options for {@link ScratchSession.start}. */
export interface ScratchSessionOptions {
  /** The checkout whose plugin and `vox mcp` the session loads. */
  readonly checkout: string;
  /** The session's working directory: the checkout by default. It must be a folder Claude Code already trusts. */
  readonly cwd: string;
  readonly port: number;
  /** The run's directory: the plugin copy, MCP config and debug log go here. */
  readonly runDir: string;
  /** Tools the session may use without a prompt, e.g. `Bash(git branch:*)`. */
  readonly allowedTools: readonly string[];
  /** The session's model; a fast one by default, since the loop tests the bridge, not Claude. */
  readonly model?: string;
  /** Learns the terminal's id at once, so teardown can end it even if start-up fails later. */
  readonly onTerminal: (id: string) => void;
}

/** A running scratch session. */
export class ScratchSession {
  readonly sessionId: string;
  readonly terminal: string;
  readonly pluginDir: string;
  readonly debugFile: string;

  private constructor(sessionId: string, terminal: string, pluginDir: string, debugFile: string) {
    this.sessionId = sessionId;
    this.terminal = terminal;
    this.pluginDir = pluginDir;
    this.debugFile = debugFile;
  }

  static async start(opts: ScratchSessionOptions): Promise<ScratchSession> {
    const sessionId = randomUUID();
    const pluginDir = join(opts.runDir, "plugin-vox");
    copyPluginForPort(opts.checkout, pluginDir, opts.port);
    const mcpConfig = join(opts.runDir, "mcp.json");
    writeFileSync(
      mcpConfig,
      JSON.stringify({
        mcpServers: {
          vox: { command: join(opts.checkout, "packages/server/bin/vox"), args: ["mcp"], env: { VOX_PORT: String(opts.port) } },
        },
      }),
    );
    const debugFile = join(opts.runDir, "claude-debug.log");
    // A session started from inside another Claude Code session inherits its markers (its
    // messaging socket, session id, "child session"), which would make the scratch session pose as
    // that one. Start it with none of them, as from a plain shell.
    const inherited = Object.keys(process.env).filter((name) => name.startsWith(CLAUDE_ENV_PREFIX));
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith(CLAUDE_ENV_PREFIX)));
    const argv = [
      "env",
      ...inherited.flatMap((name) => ["-u", name]),
      `VOX_PORT=${String(opts.port)}`,
      "claude",
      "--session-id",
      sessionId,
      "--setting-sources",
      "project,local",
      "--settings",
      JSON.stringify({ enabledPlugins: { [INSTALLED_PLUGIN_ID]: false } }),
      "--plugin-dir",
      pluginDir,
      "--strict-mcp-config",
      "--mcp-config",
      mcpConfig,
      "--debug-file",
      debugFile,
      "--model",
      opts.model ?? "sonnet",
      // Prompts behave as a user's default session does; the scenario allows what it needs.
      "--permission-mode",
      "default",
      ...(opts.allowedTools.length > 0 ? ["--allowedTools", ...opts.allowedTools] : []),
    ];
    const out = await exec("hc", ["run", "--bg", "--json", "--no-notify", "--name", `vox-e2e-${sessionId.slice(0, 8)}`, "--cwd", opts.cwd, ...argv], { env });
    const terminal = (JSON.parse(out) as { address?: string }).address;
    if (terminal === undefined) throw new Error(`hc run returned no terminal: ${out}`);
    opts.onTerminal(terminal);
    return new ScratchSession(sessionId, terminal, pluginDir, debugFile);
  }

  /** The terminal's screen and history, as `hc read` prints it. */
  read(): Promise<string> {
    return exec("hc", ["read", this.terminal]);
  }

  /** Waits until the terminal's screen matches `pattern`, failing with `what` after `timeoutMs`. */
  async waitForScreen(what: string, pattern: { test(screen: string): boolean }, timeoutMs = 60_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const screen = await this.read().catch(() => "");
      if (pattern.test(screen)) return screen;
      if (Date.now() > deadline) throw new Error(`scratch session: timed out waiting for ${what}\n--- screen ---\n${screen.slice(-3000)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  /**
   * Proves the session reaches only the run's bridge: the plugin copy names the run's port and not
   * 7331, and the debug log loaded the vox plugin from the copy only. Returns the evidence lines.
   */
  proveIsolated(port: number): string[] {
    const evidence: string[] = [];
    for (const patch of PORT_PATCHES) {
      const text = readFileSync(join(this.pluginDir, patch.file), "utf8");
      if (text.includes(String(LIVE_BRIDGE_PORT)) || !text.includes(patch.to(port))) {
        throw new Error(`isolation: ${patch.file} in the plugin copy does not name only port ${String(port)}`);
      }
      evidence.push(`${patch.file}: ${patch.to(port)}`);
    }
    evidence.push(...vetPluginCopies(readFileSync(this.debugFile, "utf8"), this.pluginDir));
    return evidence;
  }

  /** Ends the session's terminal by its id and removes it. */
  async stop(): Promise<void> {
    await exec("hc", ["kill", this.terminal]).catch(() => "");
    await exec("hc", ["rm", this.terminal]).catch(() => "");
  }
}

/** Ends terminal `id` (one this run started) and removes it; used when start-up failed midway. */
export async function stopTerminal(id: string): Promise<void> {
  await exec("hc", ["kill", id]).catch(() => "");
  await exec("hc", ["rm", id]).catch(() => "");
}
