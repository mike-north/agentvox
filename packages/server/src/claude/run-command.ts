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
import { execFile, spawn, type ChildProcess } from "node:child_process";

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

/** The most stdout a command may print before it is stopped, as with {@link execRunCommand}. */
const MAX_COMMAND_OUTPUT_BYTES = 8 * 1024 * 1024;

/** How long {@link CommandRunner.close} lets a command exit on `SIGTERM` before it sends `SIGKILL`. */
export const COMMAND_STOP_GRACE_MS = 1_000;

/**
 * Runs commands the way {@link execRunCommand} does, and owns every command it starts, and what
 * those commands spawned, until the command exits.
 */
export interface CommandRunner {
  /** Runs one command; rejects at once, starting nothing, once {@link close} has been called. */
  readonly run: RunCommand;
  /**
   * Stops every command still running, with the processes it spawned (`SIGTERM`, then `SIGKILL`
   * after {@link COMMAND_STOP_GRACE_MS}), and resolves once each command has exited. Their runs
   * reject. Idempotent.
   */
  close(): Promise<void>;
}

/**
 * Signals the process group a runner's command leads. Only called with the `pid` of a child this
 * runner spawned, which leads its own group (it is started detached): never pid 0 or a pid the
 * runner did not get from a successful spawn, since either would reach the bridge's own group.
 */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

/**
 * A {@link CommandRunner} backed by `spawn`, with the same environment, timeout and output
 * limit as {@link execRunCommand}. Each command leads its own process group so that stopping it
 * reaches its helpers; a terminal's Ctrl-C therefore does not reach a command directly, and the
 * runner's close is what stops it.
 */
export function createCommandRunner(): CommandRunner {
  let closed = false;
  /** Each command still running, with the promise that settles once it has exited. */
  const running = new Map<ChildProcess, Promise<void>>();

  const run: RunCommand = (file, args) => {
    if (closed) return Promise.reject(new Error(`${file} not run: the command runner is closed`));
    return new Promise((resolve, reject) => {
      // `spawn`, not `execFile`: `execFile` does not pass `detached` on, and the command must lead its own group.
      const child = spawn(file, [...args], {
        env: scrubbedEnv(),
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const chunks: Buffer[] = [];
      let size = 0;
      let failure: Error | null = null;
      const fail = (message: string, cause?: unknown): void => {
        failure ??= new Error(`${file} failed: ${message}`, { cause });
      };
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_COMMAND_OUTPUT_BYTES) {
          fail("stdout exceeded the output limit");
          if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
          return;
        }
        chunks.push(chunk);
      });
      const drained = new Promise<void>((done) => {
        child.stdout.once("close", () => { done(); });
        // A child that never spawned has a pipe that never closes; its `error` settles the run.
        child.once("error", () => { done(); });
      });
      const timer = setTimeout(() => {
        fail(`timed out after ${String(COMMAND_TIMEOUT_MS)} ms`);
        if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
      }, COMMAND_TIMEOUT_MS);
      // `exit` rather than `close`: a grandchild holding the pipe open must not keep close() waiting.
      running.set(
        child,
        new Promise((done) => {
          const finish = (): void => {
            clearTimeout(timer);
            running.delete(child);
            done();
          };
          child.once("exit", (code, signal) => {
            if (failure === null && (code !== 0 || signal !== null)) {
              fail(signal !== null ? `killed by ${signal}` : `exited with code ${String(code)}`);
            }
            finish();
            // Output is complete once the pipe has drained, which can follow `exit`.
            void drained.then(() => {
              if (failure !== null) reject(failure);
              else resolve(Buffer.concat(chunks).toString("utf8"));
            });
          });
          // A child that never spawned (a missing binary) emits `error` and no `exit`.
          child.once("error", (error) => {
            if (child.pid === undefined) {
              finish();
              reject(new Error(`${file} failed: ${error.message}`, { cause: error }));
            }
          });
        }),
      );
    });
  };

  const close = async (): Promise<void> => {
    closed = true;
    const exits = [...running.values()];
    // A child without a pid has not spawned (or failed to): there is nothing to signal.
    for (const child of running.keys()) if (child.pid !== undefined) signalGroup(child.pid, "SIGTERM");
    const escalate = setTimeout(() => {
      for (const child of running.keys()) if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
    }, COMMAND_STOP_GRACE_MS);
    try {
      await Promise.all(exits);
    } finally {
      clearTimeout(escalate);
    }
  };

  return { run, close };
}
