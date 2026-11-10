/**
 * The scratch session's port guard: a Claude Code command hook that the run's own `--settings`
 * loads for `SessionStart` and for every `PreToolUse`. It is the first of two layers that keep
 * the scratch session off the live bridge, rather than a permission prompt nobody answers.
 *
 * On `PreToolUse` it refuses (exit 2, which Claude Code treats as a block whatever the permission
 * rules say) any tool call whose input:
 *  - names a guarded port (7331, and the run's probe port) as a number;
 *  - names a loopback host with any port other than the run's own;
 *  - mentions `VOX_PORT` in any way other than `VOX_PORT=<the run's port>`, bare or quoted
 *    (reading it, unsetting it, appending to it or naming it through another variable are all
 *    refused; a backslash or an empty quote inside the name does not hide it);
 *  - uses `unset`, runs `env` with an emptied environment or an unset variable (`env -i`, `env -`,
 *    `env -u`), or `exec -c`, any of which drops the session's `VOX_PORT` so that `vox` falls back
 *    to 7331; or runs `env -S`, which can spell those inside one argument;
 *  - runs text it cannot read: `eval`, or base64 decoded;
 *  - runs a program that starts commands outside the session's sandbox (Herdr's `hc` and its other
 *    clients, `open`, `osascript`, `launchctl`, `agtermctl`): what those start does not inherit
 *    the kernel rule below;
 *  - runs `vox` on the command line, when the run checks the `say` MCP tool alone;
 *  - writes a file (Write, Edit, NotebookEdit) outside the session's own folder, or names the
 *    user's Claude Code config (`.claude/`, `.claude.json`) in a Bash command: the session runs in
 *    the user's config, and anything it wrote there (a memory file, say) would outlive the run if
 *    the run were killed before its purge.
 * The rules about shell variables do not read the `say` tool's text, which is spoken and never run.
 *
 * It reads the tool input's text, so what the input does not spell out is beyond it: a port
 * computed from parts, loopback written as a number, a script written earlier and run by name, a
 * variable's name or a path assembled from parts, a command name split by quotes. The second layer
 * covers the ports: the session runs under the kernel rule of `scripts/test-sandboxed.sh`, which
 * refuses every connection to 7331 and the probe port from the session and every process it
 * starts, however the address was spelled, refuses running the launchers above, and refuses
 * connecting to Herdr's socket and to the user's bridge sockets. Writes into the user's Claude
 * Code config by Bash have no second layer: a path the text does not spell (`cd ~; cd .cl''aude`)
 * is beyond the guard, and the run's purge and trace check afterwards are what catch it.
 *
 * At `SessionStart` it also proves that kernel rule holds for the session: it tries to connect,
 * from inside the session, to the rule's canary port and to the run's probe port (never to 7331),
 * and logs whether the kernel denied each.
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
import { connect } from "node:net";
import { isAbsolute, resolve, sep } from "node:path";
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
  /**
   * Ports the guard tries to connect to at `SessionStart`, to prove the kernel rule denies them:
   * the rule's canary and the run's probe port. Never 7331, which a session without the rule would
   * reach.
   */
  readonly kernelProbePorts: readonly number[];
  /** The folders the session may write files in: its own working directory. */
  readonly writableDirs: readonly string[];
}

/**
 * What a connection attempt from inside the session met: `denied` by the kernel rule (EPERM),
 * `refused` (nothing listens, and no rule stopped it), `connected`, or another error's code.
 */
export type KernelOutcome = "denied" | "refused" | "connected" | `error ${string}`;

/** The guard's answer for one tool call. */
export type GuardVerdict = { readonly allow: true } | { readonly allow: false; readonly reason: string };

/** One line of the guard log. */
export type GuardRecord =
  | {
      readonly event: "SessionStart";
      readonly sessionId: string | null;
      readonly envFile: string | null;
      readonly voxPort: string | null;
      /** Each of {@link GuardConfig.kernelProbePorts} and what connecting to it met. */
      readonly kernel: readonly { readonly port: number; readonly outcome: KernelOutcome }[];
    }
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
/** Every mention of `VOX_PORT`, and what follows it. */
const VOX_PORT_MENTION = /VOX_PORT/g;
/** `unset` as a word. */
const UNSET = /(?<![\w.-])unset(?![\w.-])/;
/** `env` (bare, by path or escaped) as a command word, followed by the rest of its simple command. */
const ENV_COMMAND = /(?:^|[\s;&|(`'"=\\])(?:[^\s;&|()`'"]*\/)?env(?=\s)([^;&|\n]*)/g;
/** `env` options that take a separate argument. */
const ENV_OPTIONS_WITH_ARGUMENT = new Set(["-C", "-P", "--chdir"]);
/** `exec` with `-c`, which runs its command with an emptied environment. */
const EXEC_CLEARED = /(?<![\w.-])exec(?:\s+-[a-z]+)*\s+-[a-z]*c/;
/** Commands that run text the guard cannot read: `eval`, and base64 decoded. */
const HIDDEN_TEXT = /(?<![\w.-])eval(?![\w.-])|\bbase64\b[^;&|\n]*\s(?:-d|-D|--decode)\b/;

/**
 * The programs that start a command outside the session's sandbox, run as a command: after the
 * start, a separator or a launcher word, by path or escaped. What they start does not inherit the
 * kernel rule (Herdr's daemon starts `hc run`'s program; LaunchServices starts what `open` and
 * `osascript` name; launchd what `launchctl` submits), and `hc send` types into the user's other
 * terminals. The kernel rule refuses running them too.
 */
const OUTSIDE_LAUNCHER = /(?:^|[;&|(`\n]|\b(?:command|exec|env|nohup|xargs|time)\s)\s*\\?(?:[^\s;&|()`'"]*\/)?(?:hc|herdr|herdr-core|herdr-app|herdr-agent|open|osascript|launchctl|agtermctl)(?=[\s;&|)`]|$)/m;

/** The tool whose input is spoken text, never run: the `vox` MCP server's `say`. */
const SPOKEN_TOOL = "mcp__vox__say";

/**
 * `text` as the shell reads a word, for the variable rules: a backslash before a word character
 * and an empty pair of quotes change nothing (`V\OX_PORT`, `VOX''_PORT` both name `VOX_PORT`).
 */
function shellWords(text: string): string {
  return text.replace(/\\(?=\w)/g, "").replace(/''|""/g, "");
}

/** Every string in a tool's input, keys included, so a rule reads each as the shell would. */
function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (typeof value === "object" && value !== null) return Object.entries(value).flatMap(([key, inner]) => [key, ...stringsIn(inner)]);
  return [];
}

/**
 * Whether `text` mentions `VOX_PORT` other than as `VOX_PORT=<port>` (the port bare, or in single
 * or double quotes) ending there or at a shell separator.
 */
function mentionsVoxPortOtherwise(text: string, port: number): boolean {
  const words = shellWords(text);
  const allowed = [`VOX_PORT=${String(port)}`, `VOX_PORT="${String(port)}"`, `VOX_PORT='${String(port)}'`];
  for (const match of words.matchAll(VOX_PORT_MENTION)) {
    const at = match.index;
    const before = words.slice(Math.max(0, at - 1), at);
    const form = allowed.find((a) => words.startsWith(a, at));
    const after = form === undefined ? "" : words.slice(at + form.length, at + form.length + 1);
    if (form === undefined || !/^(?:$|[\s;&|)])/.test(after) || /[\w$]/.test(before)) return true;
  }
  return false;
}

/**
 * Whether `text` runs `env` so that a variable is dropped: an emptied environment (`-i`, `-`,
 * `--ignore-environment`), an unset variable (`-u`, `--unset`), or a split string (`-S`), which
 * can hold either inside one argument.
 */
function runsEnvDropping(text: string): boolean {
  for (const match of text.matchAll(ENV_COMMAND)) {
    const words = (match[1] ?? "").trim().split(/\s+/).filter((w) => w !== "");
    for (let i = 0; i < words.length; i++) {
      const word = words[i] ?? "";
      if (word === "-" || /^--(?:ignore-environment|unset|split-string)/.test(word) || /^-[a-zA-Z]*[iuS]/.test(word)) return true;
      if (ENV_OPTIONS_WITH_ARGUMENT.has(word)) i++;
      else if (!word.startsWith("-")) break;
    }
  }
  return false;
}

/** The tools that write a file, and the input field naming it. */
const FILE_WRITERS: Readonly<Record<string, string>> = { Write: "file_path", Edit: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path" };
/** A path into the user's Claude Code config: its folder (`.claude`, with or without a slash) or its global file. */
const CLAUDE_CONFIG_PATH = /\.claude(?![\w-])/;

/** Whether `path`, made absolute and normalized, lies inside one of `dirs`. */
function isInside(path: string, dirs: readonly string[]): boolean {
  if (!isAbsolute(path)) return false;
  const resolved = resolve(path);
  return dirs.some((dir) => resolved === resolve(dir) || resolved.startsWith(`${resolve(dir)}${sep}`));
}

/** `vox` run as a command: at the start, after a separator, quote or path slash. */
const VOX_COMMAND = /(?:^|[\s;&|(`'"/=])vox(?:\s|$)/;

/**
 * What every refusal about ports tells the session to do instead. A refusal is quoted back by the
 * session, in its terminal and in what it says aloud, so it names no guarded port (the quote would
 * be refused in turn) and no port to set (a session told its bridge's port answered with
 * `VOX_PORT=<that port> vox say …`, which no `vox say` allow rule matches, and stalled on a
 * permission prompt). Nor does any refusal hold words another rule refuses (the variable's name,
 * `unset`), so a reply quoting one goes through.
 */
const RUN_VOX_AS_IT_IS = "vox in this session already reaches its own bridge: run it as it is, naming no port.";

/** Decides whether the session may make this tool call. */
export function guardToolCall(config: GuardConfig, toolName: string, toolInput: unknown): GuardVerdict {
  const text = JSON.stringify(toolInput ?? null);
  for (const port of config.guardedPorts) {
    if (new RegExp(`(?<![0-9])${String(port)}(?![0-9])`).test(text)) {
      return { allow: false, reason: `port guard: this session may not name that port. ${RUN_VOX_AS_IT_IS}` };
    }
  }
  for (const match of text.matchAll(LOOPBACK)) {
    const port = match[1];
    if (port !== undefined && port !== String(config.runPort)) {
      return { allow: false, reason: `port guard: this session may reach only 127.0.0.1:${String(config.runPort)} on loopback, not ${match[0]}` };
    }
  }
  // Spoken text is never run, so the rules about the shell's variables do not read it.
  const strings = toolName === SPOKEN_TOOL ? [] : stringsIn(toolInput);
  if (strings.some((s) => mentionsVoxPortOtherwise(s, config.runPort))) {
    return { allow: false, reason: `port guard: this session may not change or read the port variable. ${RUN_VOX_AS_IT_IS}` };
  }
  if (strings.some((s) => UNSET.test(s) || EXEC_CLEARED.test(s) || runsEnvDropping(s))) {
    return { allow: false, reason: `port guard: removing environment variables is off in this session, since vox would then use its default port. ${RUN_VOX_AS_IT_IS}` };
  }
  if (strings.some((s) => HIDDEN_TEXT.test(s))) {
    return { allow: false, reason: "port guard: running a command from text the guard cannot read, such as a decoded string, is off in this session; write the command out." };
  }
  const writes = FILE_WRITERS[toolName];
  if (writes !== undefined) {
    const path = typeof toolInput === "object" && toolInput !== null ? (toolInput as Record<string, unknown>)[writes] : undefined;
    if (typeof path !== "string" || !isInside(path, config.writableDirs)) {
      return { allow: false, reason: `port guard: this session writes files only in its own folder (${config.writableDirs.join(", ")}), not ${typeof path === "string" ? path : "an unnamed path"}` };
    }
  }
  if (toolName === "Bash" && strings.some((s) => CLAUDE_CONFIG_PATH.test(shellWords(s)))) {
    return { allow: false, reason: "port guard: this session may not name the user's Claude Code config (.claude/ or .claude.json) in a command" };
  }
  if (toolName === "Bash" && strings.some((s) => OUTSIDE_LAUNCHER.test(s))) {
    return { allow: false, reason: "port guard: this session may not hand a command to a program outside its sandbox, such as Herdr's terminal client or the macOS app launchers; run it directly." };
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

/** How long a kernel probe may take; a denied or refused connect answers at once. */
const KERNEL_PROBE_MS = 2000;

/** Tries to connect to `127.0.0.1:port` from this process and says what met the attempt. */
export function probeKernel(port: number): Promise<KernelOutcome> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (outcome: KernelOutcome): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      done("error ETIMEDOUT");
    }, KERNEL_PROBE_MS);
    socket.once("connect", () => {
      done("connected");
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      done(err.code === "EPERM" ? "denied" : err.code === "ECONNREFUSED" ? "refused" : `error ${err.code ?? err.message}`);
    });
  });
}

/** Runs as a hook: reads the payload on stdin and answers by exit code. Fails closed. */
async function main(configPath: string): Promise<void> {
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
    const kernel: { port: number; outcome: KernelOutcome }[] = [];
    for (const port of config.kernelProbePorts) kernel.push({ port, outcome: await probeKernel(port) });
    record({ event: "SessionStart", sessionId, envFile, voxPort: process.env["VOX_PORT"] ?? null, kernel });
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
  void main(configPath);
}
