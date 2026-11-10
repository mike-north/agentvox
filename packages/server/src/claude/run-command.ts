/**
 * Process-execution seam for the Claude Code side of the bridge.
 *
 * Session discovery and interrupt detection shell out to `claude`, `tmux`, `ps` and `agtermctl`.
 * Routing every call through a {@link RunCommand} lets tests inject recorded command output
 * instead of touching the real machine (or sending real keystrokes). Real commands run with a
 * scrubbed environment ({@link scrubbedEnv}).
 */
import { execFile } from "node:child_process";

/**
 * Runs `file` with `args` (no shell) and resolves with its stdout.
 * Rejects when the binary is missing, exits non-zero, or exceeds the timeout; callers decide
 * whether that failure is fatal or just means "capability unavailable".
 */
export type RunCommand = (file: string, args: readonly string[]) => Promise<string>;

/** Variables a child may inherit by exact name: where to find programs, the user and their terminal. */
const CHILD_ENV_NAMES: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "TMPDIR",
  "TMUX",
  "TMUX_PANE",
  "TMUX_TMPDIR",
  "LANG",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "XDG_CURRENT_DESKTOP",
  "XDG_SESSION_TYPE",
  "XDG_DATA_DIRS",
  "XDG_CONFIG_DIRS",
  "DESKTOP_SESSION",
  "BROWSER",
  "DBUS_SESSION_BUS_ADDRESS",
  "__CF_USER_TEXT_ENCODING",
  "CLAUDE_CONFIG_DIR",
]);

/** Variable-name prefixes a child may inherit: the locale, and the agterm session it controls. */
const CHILD_ENV_PREFIXES: readonly string[] = ["LC_", "AGTERM_"];

/**
 * The environment a child process gets: only what these tools need to find programs and the
 * user's terminal. Loader hooks (`NODE_OPTIONS`, `LD_*`, `DYLD_*`), API endpoints and credentials
 * are never passed on, however they came to be in the bridge's own environment.
 */
export function scrubbedEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (CHILD_ENV_NAMES.has(name) || CHILD_ENV_PREFIXES.some((prefix) => name.startsWith(prefix)))
      out[name] = value;
  }
  return out;
}

/** Upper bound for any single external command; these are all quick local queries. */
export const COMMAND_TIMEOUT_MS = 10_000;

/** Production {@link RunCommand} backed by `node:child_process` `execFile`. */
export const execRunCommand: RunCommand = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        encoding: "utf8",
        env: scrubbedEnv(),
      },
      (error, stdout) => {
        if (error) reject(new Error(`${file} failed: ${error.message}`, { cause: error }));
        else resolve(stdout);
      },
    );
  });
