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
 *    the kernel rule below.
 *    These two rules read the command line as the shell splits it, so a word inside quoted text
 *    (`vox say "It is closed; open it later"`) is not a command. They judge the command word of
 *    each simple command: the first word after a separator (`;`, `&`, `|`, a parenthesis, a
 *    newline) or inside a `$(…)` or backtick substitution, once variable assignments, the reserved
 *    words `{ ! if then elif else while until do time`, and the prefixes `builtin command exec
 *    env nohup xargs nice caffeinate sudo timeout stdbuf arch script` (with their options and
 *    leading arguments) are skipped. They also judge the script of a shell's `-c` (`sh -c`,
 *    `bash -c -- …`) and each command of `find -exec`, `-execdir`, `-ok` and `-okdir`. Quoting with
 *    `'…'`, `"…"`, `$'…'` and backslashes is undone first, so `'open' x` and `o''pen x` are read as
 *    `open x`. A command line whose quotes do not balance is read by its raw text instead;
 *  - runs `vox` on the command line, when the run checks the `say` MCP tool alone;
 *  - writes a file (Write, Edit, NotebookEdit) outside the session's own folder, or names the
 *    user's Claude Code config (`.claude/`, `.claude.json`) in a Bash command: the session runs in
 *    the user's config, and anything it wrote there (a memory file, say) would outlive the run if
 *    the run were killed before its purge.
 * The rules about shell variables do not read the `say` tool's text, which is spoken and never run.
 *
 * It reads the tool input's text, so what the input does not spell out is beyond it: a port
 * computed from parts, loopback written as a number, a script written earlier and run by name, a
 * variable's name or a path assembled from parts. For the launcher and hidden-text rules that
 * includes: a function or an alias that names a launcher in an earlier command (`alias o=open`
 * then `o x`); a command name built when the line runs (`"$(echo open)" x`); an interpreter's own
 * exec (`python3 -c`, `node -e`, `perl -e`); a wrapper or reserved word not listed above; and an
 * open quote before the launcher (`bash -c 'open x`), which the shell itself would refuse. The second layer
 * is the kernel rule of `scripts/test-sandboxed.sh`, which the session and every process it starts
 * run under: it refuses every connection to 7331 and the probe port, however the address was
 * spelled, refuses running the launchers above by their paths, and refuses connecting to Herdr's
 * socket and to the user's bridge sockets. That rule is a deny list on top of `allow default`, so it
 * leaves open: copies of the listed launchers at other paths; Unix sockets outside the guarded
 * folders whose programs, outside the sandbox, act for their client; files that something outside
 * the sandbox runs later (shell rc files, LaunchAgents, a crontab, git hooks); and launch routes
 * over Mach rather than a socket or an exec, which no socket or exec rule sees. Writes into the
 * user's Claude Code config by Bash have no second layer either: a path the text does not spell
 * (`${D}de`) is beyond the guard, and the run's purge and trace check afterwards are what catch it.
 *
 * At `SessionStart` it also proves that kernel rule holds for the session: it tries to connect,
 * from inside the session, to the rule's canary port and to the run's probe port (never to 7331),
 * and logs whether the kernel denied each.
 *
 * On `SessionStart` it writes the session's Bash environment through `CLAUDE_ENV_FILE`: the
 * run's `vox` wrapper first on `PATH`, the `node` it runs with next, and `VOX_PORT` set to the run's port. Claude Code applies that
 * file after its shell snapshot, which rebuilds `PATH` from a login shell and would otherwise
 * drop or demote an entry passed in the session's own environment.
 *
 * Every decision is appended to the run's guard log (JSON lines), which the runner reads to prove
 * that the guard loaded before the call and that every tool call the session made went through it.
 * If hook processing or audit logging fails, the hook exits with the blocking status 2.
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

// BEGIN GENERATED VOX CONTRACTS
// Run pnpm generate:contracts to update this block.
const MASKED_REPLY_TOKEN = "vrt_…";
const REPLY_TOKEN_FRAGMENT_IN_TEXT = new RegExp("vrt_[A-Za-z0-9_-]+", "gu");
// END GENERATED VOX CONTRACTS

/** What the guard is told about its run, written by the runner beside the settings. */
export interface GuardConfig {
  /** The run's own bridge port: the one port a tool call may name on a loopback host. */
  readonly runPort: number;
  /** Ports no tool call may name at all: the live bridge's and the run's probe listener's. */
  readonly guardedPorts: readonly number[];
  /** Refuse `vox` on the command line, so a run proves the `say` MCP tool on its own. */
  readonly forbidVoxCli: boolean;
  /** The directory holding the run's `vox` wrapper, put first on the session's Bash `PATH`. */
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
  return text.replace(REPLY_TOKEN_FRAGMENT_IN_TEXT, () => MASKED_REPLY_TOKEN).slice(0, INPUT_CHARS);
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
/**
 * The programs that start a command outside the session's sandbox. What they start does not
 * inherit the kernel rule (Herdr's daemon starts `hc run`'s program; LaunchServices starts what
 * `open` and `osascript` name; launchd what `launchctl` submits), and `hc send` types into the
 * user's other terminals. The kernel rule refuses running them too, by their paths.
 */
const OUTSIDE_LAUNCHERS = new Set(["hc", "herdr", "herdr-core", "herdr-app", "herdr-agent", "open", "osascript", "launchctl", "agtermctl"]);

/**
 * How a prefix that runs its arguments as another command is read: the options that take a
 * separate argument, and how many plain arguments come before the command (`timeout 5 open x`,
 * `script -q /dev/null open x`). Any other word starting with `-` is an option on its own.
 */
interface PrefixShape {
  readonly optionsWithArgument: readonly string[];
  readonly leadingArguments: number;
}

/**
 * Commands that run their arguments as another command, so the command word comes after them:
 * the shell's own (`builtin`, `command`, `exec`) and the common wrappers.
 */
const COMMAND_PREFIXES: ReadonlyMap<string, PrefixShape> = new Map([
  ["builtin", { optionsWithArgument: [], leadingArguments: 0 }],
  ["command", { optionsWithArgument: [], leadingArguments: 0 }],
  ["exec", { optionsWithArgument: ["-a"], leadingArguments: 0 }],
  ["env", { optionsWithArgument: ["-C", "-P", "-S", "-u", "--chdir", "--split-string", "--unset"], leadingArguments: 0 }],
  ["nohup", { optionsWithArgument: [], leadingArguments: 0 }],
  ["xargs", { optionsWithArgument: ["-E", "-I", "-J", "-L", "-P", "-R", "-S", "-a", "-d", "-n", "-s"], leadingArguments: 0 }],
  ["nice", { optionsWithArgument: ["-n"], leadingArguments: 0 }],
  ["caffeinate", { optionsWithArgument: ["-t", "-w"], leadingArguments: 0 }],
  ["sudo", { optionsWithArgument: ["-C", "-D", "-R", "-T", "-U", "-g", "-h", "-p", "-r", "-t", "-u"], leadingArguments: 0 }],
  ["timeout", { optionsWithArgument: ["-k", "-s", "--kill-after", "--signal"], leadingArguments: 1 }],
  ["stdbuf", { optionsWithArgument: ["-e", "-i", "-o"], leadingArguments: 0 }],
  ["arch", { optionsWithArgument: [], leadingArguments: 0 }],
  ["script", { optionsWithArgument: ["-T", "-t"], leadingArguments: 1 }],
]);

/**
 * Reserved words after which the next word is again in command position (`{ open x; }`,
 * `if …; then open x; fi`, `! open x`), and `time`, the keyword (with its `-p`).
 */
const COMMAND_KEYWORDS = new Set(["!", "{", "do", "elif", "else", "if", "then", "time", "until", "while"]);

/** `find`'s actions whose arguments, up to `;` or `+`, are a command it runs. */
const FIND_EXEC_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** Shells whose `-c` argument is a command line of its own. */
const SHELLS = new Set(["bash", "dash", "ksh", "sh", "zsh"]);

/**
 * For text the splitter cannot read (unbalanced quotes), the raw-text forms of the rules on
 * command words: a launcher after the start, a separator or a prefix word, by path or escaped; and
 * `eval`, or base64 decoded, anywhere.
 */
const OUTSIDE_LAUNCHER_TEXT = /(?:^|[;&|(`\n]|\b(?:command|exec|env|nohup|xargs|time)\s)\s*\\?(?:[^\s;&|()`'"]*\/)?(?:hc|herdr|herdr-core|herdr-app|herdr-agent|open|osascript|launchctl|agtermctl)(?=[\s;&|)`]|$)/m;
const HIDDEN_TEXT = /(?<![\w.-])eval(?![\w.-])|\bbase64\b[^;&|\n]*\s(?:-d|-D|--decode)\b/;

/** One simple command's words, as the shell passes them on: quotes and escapes removed. */
type SimpleCommand = readonly string[];

/** The text between `open` at `start` and its matching `close`, or null if it never closes. */
function enclosed(text: string, start: number, open: string, close: string): { inner: string; end: number } | null {
  let depth = 1;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === close && --depth === 0) return { inner: text.slice(start, i), end: i };
    else if (c === open && open !== close) depth++;
  }
  return null;
}

/**
 * Splits a command line into its simple commands, reading quotes as the shell does: a separator
 * (`;`, `&`, `|`, a parenthesis, a newline, a backtick) inside quotes is text, not a separator, and
 * a word inside quotes is an argument, never a command. The commands inside a `$(…)` or backtick
 * substitution, in or out of double quotes, are commands too. A `#` that starts a word comments the
 * line out. Null when the quotes do not balance, so a caller can fall back to the raw text.
 */
function simpleCommands(text: string): SimpleCommand[] | null {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const endWord = (): void => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  /** Adds the commands of a substitution's text; false if they do not parse. */
  const substitute = (inner: string): boolean => {
    const nested = simpleCommands(inner);
    if (nested === null) return false;
    commands.push(...nested.map((c) => [...c]));
    return true;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? "";
    if (c === "\\") {
      if (text[i + 1] !== "\n") {
        word += text[i + 1] ?? "";
        inWord = true;
      }
      i++;
    } else if (c === "$" && text[i + 1] === "'") {
      // ANSI-C quoting: `$'open x'` is the text `open x`, with backslash escapes.
      let j = i + 2;
      for (; j < text.length && text[j] !== "'"; j++) {
        if (text[j] === "\\") {
          const next = text[j + 1] ?? "";
          word += next === "n" ? "\n" : next === "t" ? "\t" : next;
          j++;
        } else word += text[j] ?? "";
      }
      if (j >= text.length) return null;
      inWord = true;
      i = j;
    } else if (c === "'") {
      const close = text.indexOf("'", i + 1);
      if (close < 0) return null;
      word += text.slice(i + 1, close);
      inWord = true;
      i = close;
    } else if (c === '"') {
      inWord = true;
      let j = i + 1;
      for (; j < text.length && text[j] !== '"'; j++) {
        const d = text[j] ?? "";
        if (d === "\\") {
          const next = text[j + 1] ?? "";
          word += "$`\"\\\n".includes(next) ? next : `\\${next}`;
          j++;
        } else if (d === "$" && text[j + 1] === "(") {
          const sub = enclosed(text, j + 2, "(", ")");
          if (sub === null || !substitute(sub.inner)) return null;
          j = sub.end;
        } else if (d === "`") {
          const sub = enclosed(text, j + 1, "`", "`");
          if (sub === null || !substitute(sub.inner)) return null;
          j = sub.end;
        } else word += d;
      }
      if (j >= text.length) return null;
      i = j;
    } else if (";&|()`\n".includes(c)) {
      endCommand();
    } else if (/\s/.test(c)) {
      endWord();
    } else if (c === "#" && !inWord) {
      const newline = text.indexOf("\n", i);
      if (newline < 0) break;
      i = newline - 1;
    } else {
      word += c;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

/** A word's program name: what follows its last slash. */
function programName(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

/** A variable assignment word, `NAME=value` or `NAME+=value`. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

/**
 * The command a simple command runs, and the index of its word: after any variable assignments,
 * any reserved word that leaves the next word in command position ({@link COMMAND_KEYWORDS}), and
 * any prefix that runs its arguments ({@link COMMAND_PREFIXES}, with its options, its leading
 * arguments and, for `env`, its assignments). Null when no word is left.
 */
function commandWord(command: SimpleCommand): { name: string; at: number } | null {
  let i = 0;
  while (i < command.length) {
    const word = command[i] ?? "";
    if (ASSIGNMENT.test(word)) {
      i++;
      continue;
    }
    if (COMMAND_KEYWORDS.has(word)) {
      i++;
      if (word === "time" && command[i] === "-p") i++;
      continue;
    }
    const name = programName(word);
    const shape = COMMAND_PREFIXES.get(name);
    if (shape === undefined) return { name, at: i };
    i++;
    while (i < command.length) {
      const option = command[i] ?? "";
      if (option === "--") {
        i++;
        break;
      }
      if (option.startsWith("-")) i += shape.optionsWithArgument.includes(option) ? 2 : 1;
      else if (name === "env" && ASSIGNMENT.test(option)) i++;
      else break;
    }
    i += shape.leadingArguments;
  }
  return null;
}

/**
 * The commands one simple command runs besides itself: a shell's `-c` script (`sh -c 'open x'`,
 * `bash -c -- 'open x'`), and each command `find` runs for an `-exec`, `-execdir`, `-ok` or
 * `-okdir` action. Null if a script does not parse.
 */
function commandsWithin(command: SimpleCommand): SimpleCommand[] | null {
  const run = commandWord(command);
  if (run === null) return [];
  if (SHELLS.has(run.name)) {
    const flag = command.findIndex((w, k) => k > run.at && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
    if (flag < 0) return [];
    const script = command[flag + 1] === "--" ? command[flag + 2] : command[flag + 1];
    return script === undefined ? [] : commandsRun(script);
  }
  if (run.name === "find") {
    const within: SimpleCommand[] = [];
    for (let k = run.at + 1; k < command.length; k++) {
      if (!FIND_EXEC_ACTIONS.has(command[k] ?? "")) continue;
      let end = k + 1;
      while (end < command.length && command[end] !== ";" && command[end] !== "+") end++;
      const action = command.slice(k + 1, end);
      const nested = commandsWithin(action);
      if (nested === null) return null;
      within.push(action, ...nested);
      k = end;
    }
    return within;
  }
  return [];
}

/**
 * Every simple command `text` runs, with those each runs within it ({@link commandsWithin}), or
 * null if any part does not parse.
 */
function commandsRun(text: string): SimpleCommand[] | null {
  const top = simpleCommands(text);
  if (top === null) return null;
  const all: SimpleCommand[] = [];
  for (const command of top) {
    const within = commandsWithin(command);
    if (within === null) return null;
    all.push(command, ...within);
  }
  return all;
}

/** Whether `text` runs one of {@link OUTSIDE_LAUNCHERS} as a command. */
function runsOutsideLauncher(text: string): boolean {
  const commands = commandsRun(text);
  if (commands === null) return OUTSIDE_LAUNCHER_TEXT.test(text);
  return commands.some((c) => OUTSIDE_LAUNCHERS.has(commandWord(c)?.name ?? ""));
}

/** Whether `text` runs a command from text the guard cannot read: `eval`, or `base64` decoding. */
function runsHiddenText(text: string): boolean {
  const commands = commandsRun(text);
  if (commands === null) return HIDDEN_TEXT.test(text);
  return commands.some((c) => {
    const run = commandWord(c);
    if (run === null) return false;
    return run.name === "eval" || (run.name === "base64" && c.slice(run.at + 1).some((w) => w === "-d" || w === "-D" || w === "--decode"));
  });
}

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
  if (strings.some(runsHiddenText)) {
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
  if (toolName === "Bash" && strings.some(runsOutsideLauncher)) {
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
  const config = JSON.parse(readFileSync(configPath, "utf8")) as GuardConfig;
  const parsed: unknown = JSON.parse(readFileSync(0, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("the hook payload is not an object");
  const payload = parsed as Record<string, unknown>;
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
  void main(configPath).catch((err: unknown) => {
    process.stderr.write(`port guard: ${err instanceof Error ? err.message : String(err)}; refusing\n`);
    process.exit(2);
  });
}
