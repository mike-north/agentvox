/**
 * The scratch session's port guard: a Claude Code command hook that the run's own `--settings`
 * loads for `SessionStart` and for every `PreToolUse`. It is what makes the scratch session
 * unable to reach the live bridge by construction, rather than by a permission prompt nobody
 * answers.
 *
 * On `PreToolUse` it refuses (exit 2, which Claude Code treats as a block whatever the permission
 * rules say) any tool call whose input:
 *  - names a guarded port (7331, and the run's probe port) as a number;
 *  - names a loopback host with any port other than the run's own;
 *  - sets `VOX_PORT` to anything but the run's port;
 *  - runs `vox` on the command line, when the run checks the `say` MCP tool alone.
 * It is a check over the tool input's text, so a port computed at run time from parts that never
 * name it (say, arithmetic) is outside what it can see; the rules above catch every form a
 * session has used or that names the port, a loopback port or `VOX_PORT` directly.
 *
 * On `SessionStart` it writes the session's Bash environment through `CLAUDE_ENV_FILE`: the
 * checkout's `vox` first on `PATH`, the `node` it runs with next, and `VOX_PORT` set to the run's port. Claude Code applies that
 * file after its shell snapshot, which rebuilds `PATH` from a login shell and would otherwise
 * drop or demote an entry passed in the session's own environment.
 *
 * Every decision is appended to the run's guard log (JSON lines), which the runner reads to prove
 * that the guard loaded before the call and that every tool call the session made went through it.
 *
 * Claude Code runs it as `node <this file> <config.json>`. Node strips the types itself, so the
 * file imports only Node built-ins and uses only syntax that stripping can erase.
 *
 * @see https://code.claude.com/docs/en/hooks (hook input, exit code 2, CLAUDE_ENV_FILE)
 */
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** What the guard is told about its run, written by the runner beside the settings. */
export interface GuardConfig {
  /** The run's own bridge port: the one port a tool call may name on a loopback host. */
  readonly runPort: number;
  /** Ports no tool call may name at all: the live bridge's and the run's probe listener's. */
  readonly guardedPorts: readonly number[];
  /** Refuse `vox` on the command line, so a run proves the `say` MCP tool on its own. */
  readonly forbidVoxCli: boolean;
  /** The directory holding the checkout's `vox`, put first on the session's Bash `PATH`. */
  readonly voxBinDir: string;
  /** The directory holding the `node` that `vox` runs its programs with, put next on that `PATH`. */
  readonly nodeDir: string;
  /** The guard log: one JSON line per decision. */
  readonly log: string;
}

/** The guard's answer for one tool call. */
export type GuardVerdict = { readonly allow: true } | { readonly allow: false; readonly reason: string };

/** One line of the guard log. */
export type GuardRecord =
  | { readonly event: "SessionStart"; readonly sessionId: string | null; readonly envFile: string | null; readonly voxPort: string | null }
  | {
      readonly event: "PreToolUse";
      readonly sessionId: string | null;
      readonly toolUseId: string | null;
      readonly tool: string;
      /** What the call would run, for a person reading why it stalled: see {@link describeToolInput}. */
      readonly input: string | null;
      readonly allow: boolean;
      readonly reason: string | null;
    };

/** The longest tool input the guard log keeps; a person needs the start of a command, not all of it. */
const INPUT_CHARS = 300;

/**
 * A tool call's input as the guard log keeps it: a Bash call's command, or any other tool's input
 * as JSON, cut to {@link INPUT_CHARS} and with every reply token masked, since the log is read
 * into reports.
 */
export function describeToolInput(toolName: string, toolInput: unknown): string | null {
  const command = toolName === "Bash" && typeof toolInput === "object" && toolInput !== null ? (toolInput as { command?: unknown }).command : undefined;
  const text = typeof command === "string" ? command : toolInput === undefined ? null : JSON.stringify(toolInput);
  if (text === null) return null;
  return text.replace(/vrt_[A-Za-z0-9_-]+/g, "vrt_…").slice(0, INPUT_CHARS);
}

/** A loopback host, optionally followed by `:` and whatever stands for its port. */
const LOOPBACK = /(?:\b127(?:\.\d{1,3}){1,3}|\blocalhost|\[::1\]|\b0\.0\.0\.0)(?::([^\s"'\\/)]*))?/gi;
/** An assignment to `VOX_PORT`, capturing the value up to the next shell separator. */
const VOX_PORT_ASSIGNMENT = /\bVOX_PORT\s*=\s*\\?["']?([^\s"'\\;&|)]*)/g;
/** `vox` run as a command: at the start, after a separator, quote or path slash. */
const VOX_COMMAND = /(?:^|[\s;&|(`'"/=])vox(?:\s|$)/;

/** Decides whether the session may make this tool call. */
export function guardToolCall(config: GuardConfig, toolName: string, toolInput: unknown): GuardVerdict {
  const text = JSON.stringify(toolInput ?? null);
  for (const port of config.guardedPorts) {
    if (new RegExp(`(?<![0-9])${String(port)}(?![0-9])`).test(text)) {
      return { allow: false, reason: `port guard: this session may not name port ${String(port)}; its bridge is on ${String(config.runPort)}` };
    }
  }
  for (const match of text.matchAll(LOOPBACK)) {
    const port = match[1];
    if (port !== undefined && port !== String(config.runPort)) {
      return { allow: false, reason: `port guard: this session may reach only 127.0.0.1:${String(config.runPort)} on loopback, not ${match[0]}` };
    }
  }
  for (const match of text.matchAll(VOX_PORT_ASSIGNMENT)) {
    if (match[1] !== String(config.runPort)) {
      return { allow: false, reason: `port guard: VOX_PORT is already ${String(config.runPort)} in this session and may not be set to anything else` };
    }
  }
  if (config.forbidVoxCli && toolName === "Bash") {
    const command = typeof toolInput === "object" && toolInput !== null ? (toolInput as { command?: unknown }).command : undefined;
    if (typeof command === "string" && VOX_COMMAND.test(command)) {
      return { allow: false, reason: "port guard: this run checks the say MCP tool, so vox on the command line is off; use the say tool" };
    }
  }
  return { allow: true };
}

/** The lines `SessionStart` adds to the session's Bash environment file. */
export function sessionEnvLines(config: GuardConfig): string {
  for (const dir of [config.voxBinDir, config.nodeDir]) if (dir.includes("'")) throw new Error(`port guard: cannot quote ${dir}`);
  return `export PATH='${config.voxBinDir}':'${config.nodeDir}':"$PATH"\nexport VOX_PORT=${String(config.runPort)}\n`;
}

/** Reads the guard log: every decision, oldest first. A missing log reads as none. */
export function readGuardLog(path: string): GuardRecord[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as GuardRecord);
}

function field(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" ? value : null;
}

/** Runs as a hook: reads the payload on stdin and answers by exit code. Fails closed. */
function main(configPath: string): void {
  let config: GuardConfig;
  let payload: Record<string, unknown>;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8")) as GuardConfig;
    const parsed: unknown = JSON.parse(readFileSync(0, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("the hook payload is not an object");
    payload = parsed as Record<string, unknown>;
  } catch (err) {
    process.stderr.write(`port guard: ${err instanceof Error ? err.message : String(err)}; refusing\n`);
    process.exit(2);
  }
  const sessionId = field(payload, "session_id");
  const record = (line: GuardRecord): void => {
    appendFileSync(config.log, `${JSON.stringify(line)}\n`);
  };
  if (payload["hook_event_name"] === "SessionStart") {
    const envFile = process.env["CLAUDE_ENV_FILE"] ?? null;
    if (envFile !== null) appendFileSync(envFile, sessionEnvLines(config));
    record({ event: "SessionStart", sessionId, envFile, voxPort: process.env["VOX_PORT"] ?? null });
    return;
  }
  if (payload["hook_event_name"] === "PreToolUse") {
    const tool = field(payload, "tool_name") ?? "";
    const verdict = guardToolCall(config, tool, payload["tool_input"]);
    const reason = verdict.allow ? null : verdict.reason;
    record({ event: "PreToolUse", sessionId, toolUseId: field(payload, "tool_use_id"), tool, input: describeToolInput(tool, payload["tool_input"]), allow: verdict.allow, reason });
    if (reason !== null) {
      process.stderr.write(`${reason}\n`);
      process.exit(2);
    }
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const configPath = process.argv[2];
  if (configPath === undefined) {
    process.stderr.write("port guard: no config path; refusing\n");
    process.exit(2);
  }
  main(configPath);
}
