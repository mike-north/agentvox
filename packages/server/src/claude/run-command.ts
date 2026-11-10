/**
 * Process-execution seam for the Claude Code side of the bridge.
 *
 * Session discovery and interrupt detection shell out to `claude`, `tmux`, `ps` and `agtermctl`.
 * Routing every call through a {@link RunCommand} lets tests inject recorded command output
 * instead of touching the real machine (or sending real keystrokes). Real commands run with a
 * scrubbed environment ({@link scrubbedEnv}).
 *
 * A long-lived owner (the bridge) runs its commands through a {@link CommandRunner}, so that when
 * it stops, no command it started outlives it: a child left running after the bridge exits could
 * still act on the user's machine, for example `claude` writing its state into `HOME`.
 */
import { execFile, type ChildProcess } from "node:child_process";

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

/** How long {@link CommandRunner.close} lets a child exit on `SIGTERM` before it sends `SIGKILL`. */
export const COMMAND_STOP_GRACE_MS = 1_000;

/**
 * Runs commands the way {@link execRunCommand} does, and owns every child it starts until that
 * child exits.
 */
export interface CommandRunner {
  /** Runs one command; rejects at once, starting nothing, once {@link close} has been called. */
  readonly run: RunCommand;
  /**
   * Stops every command still running (`SIGTERM`, then `SIGKILL` after
   * {@link COMMAND_STOP_GRACE_MS}) and resolves once each has exited, so nothing it started is
   * left running. Their runs reject. Idempotent.
   */
  close(): Promise<void>;
}

/** A {@link CommandRunner} backed by `execFile`, with the same environment, timeout and output limit as {@link execRunCommand}. */
export function createCommandRunner(): CommandRunner {
  const abort = new AbortController();
  /** Each child still running, with the promise that settles once it has exited. */
  const running = new Map<ChildProcess, Promise<void>>();

  const run: RunCommand = (file, args) => {
    if (abort.signal.aborted) return Promise.reject(new Error(`${file} not run: the command runner is closed`));
    return new Promise((resolve, reject) => {
      const child = execFile(
        file,
        [...args],
        {
          timeout: COMMAND_TIMEOUT_MS,
          maxBuffer: 8 * 1024 * 1024,
          encoding: "utf8",
          env: scrubbedEnv(),
          signal: abort.signal,
        },
        (error, stdout) => {
          if (error) reject(new Error(`${file} failed: ${error.message}`, { cause: error }));
          else resolve(stdout);
        },
      );
      // `exit` rather than `close`: a grandchild holding the pipes open must not keep close() waiting.
      running.set(
        child,
        new Promise((done) => {
          const finish = (): void => {
            running.delete(child);
            done();
          };
          child.once("exit", finish);
          // A child that never spawned (a missing binary) emits `error` and no `exit`.
          child.once("error", () => {
            if (child.pid === undefined) finish();
          });
        }),
      );
    });
  };

  const close = async (): Promise<void> => {
    const exits = [...running.values()];
    // Aborting sends each running child SIGTERM and rejects its run.
    abort.abort();
    const escalate = setTimeout(() => {
      for (const child of running.keys()) child.kill("SIGKILL");
    }, COMMAND_STOP_GRACE_MS);
    try {
      await Promise.all(exits);
    } finally {
      clearTimeout(escalate);
    }
  };

  return { run, close };
}
