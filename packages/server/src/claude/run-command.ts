/**
 * Process-execution seam for the Claude Code side of the bridge.
 *
 * Session discovery and interrupt detection shell out to `claude`, `tmux`, `ps` and `agtermctl`.
 * Routing every call through a {@link RunCommand} lets tests inject recorded command output
 * instead of touching the real machine (or sending real keystrokes). Real commands run with a
 * scrubbed environment ({@link scrubbedEnv}).
 *
 * A long-lived owner (the bridge) runs its commands through a {@link CommandRunner}, so that when
 * it stops, no command or stdout reader it started outlives it: a child left running after the
 * bridge exits could still act on the user's machine, for example `claude` writing its state into
 * `HOME`, while an inherited pipe could otherwise keep the bridge open indefinitely.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";

/**
 * Runs `file` with `args` (no shell) and resolves with its stdout.
 * Rejects when cancelled, the binary is missing, exits non-zero, or exceeds the timeout; callers decide
 * whether that failure is fatal or just means "capability unavailable".
 */
export type RunCommand = (file: string, args: readonly string[], signal?: AbortSignal) => Promise<string>;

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
export const execRunCommand: RunCommand = (file, args, signal) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        encoding: "utf8",
        env: scrubbedEnv(),
        ...(signal === undefined ? {} : { signal, killSignal: "SIGKILL" }),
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
 * Runs commands the way {@link execRunCommand} does, and owns every command it starts until its
 * returned run settles, including the command's stdout reader.
 */
export interface CommandRunner {
  /** Runs one command; rejects at once, starting nothing, once {@link close} has been called. */
  readonly run: RunCommand;
  /**
   * Stops every unsettled run by closing its stdout reader and signalling its live direct child
   * (`SIGTERM`, then `SIGKILL` after {@link COMMAND_STOP_GRACE_MS}). Resolves once each run has
   * released those resources; their runs reject. Idempotent.
   */
  close(): Promise<void>;
}

/**
 * A {@link CommandRunner} backed by `spawn`, with the same environment, timeout and output
 * limit as {@link execRunCommand}. A command stays in the bridge's own process group, so a signal
 * sent to that group (a terminal's Ctrl-C, or the hang-up of a closed tab) reaches it with the
 * bridge. The runner signals only a command it spawned, by its pid, and only once it has one: a
 * command that never spawned has no pid, and signalling pid 0 would reach the bridge's own group.
 */
export function createCommandRunner(): CommandRunner {
  let closed = false;
  /** Shutdown control for a run whose child or stdout reader remains owned by this runner. */
  const running = new Map<
    ChildProcess,
    {
      readonly settled: Promise<void>;
      /** Releases the reader, records the failure, and signals the direct child only while live. */
      readonly stop: (message: string, signal: NodeJS.Signals) => void;
    }
  >();

  const run: RunCommand = (file, args, signal) => {
    if (closed) return Promise.reject(new Error(`${file} not run: the command runner is closed`));
    if (signal?.aborted === true) return Promise.reject(new Error(`${file} not run: the command was cancelled`));
    return new Promise((resolve, reject) => {
      const child = spawn(file, [...args], {
        env: scrubbedEnv(),
        stdio: ["ignore", "pipe", "ignore"],
      });
      const chunks: Buffer[] = [];
      let size = 0;
      let failure: Error | null = null;
      let childDone = false;
      let stdoutClosed = false;
      let settled = false;
      let releaseOwnership: (() => void) | undefined;
      const ownership = new Promise<void>((done) => {
        releaseOwnership = done;
      });
      const fail = (message: string, cause?: unknown): void => {
        failure ??= new Error(`${file} failed: ${message}`, { cause });
      };
      const finish = (): void => {
        if (settled || !childDone || !stdoutClosed) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        running.delete(child);
        if (failure === null) resolve(Buffer.concat(chunks).toString("utf8"));
        else reject(failure);
        releaseOwnership?.();
      };
      const stop = (message: string, signal: NodeJS.Signals): void => {
        if (settled) return;
        fail(message);
        child.stdout.destroy();
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          child.kill(signal);
        }
        finish();
      };
      // A cancelled command must stop even if it could still act before a graceful exit.
      const abort = (): void => { stop("the command was cancelled", "SIGKILL"); };
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_COMMAND_OUTPUT_BYTES) {
          stop("stdout exceeded the output limit", "SIGKILL");
          return;
        }
        chunks.push(chunk);
      });
      child.stdout.once("close", () => {
        stdoutClosed = true;
        finish();
      });
      const timer = setTimeout(() => {
        stop(`timed out after ${String(COMMAND_TIMEOUT_MS)} ms`, "SIGKILL");
      }, COMMAND_TIMEOUT_MS);
      child.once("exit", (code, signal) => {
        childDone = true;
        if (failure === null && (code !== 0 || signal !== null)) {
          fail(signal !== null ? `killed by ${signal}` : `exited with code ${String(code)}`);
        }
        // Failed output has no value, and destroying it releases pipes inherited by descendants.
        if (failure !== null) child.stdout.destroy();
        finish();
      });
      // A child that never spawned (a missing binary) emits `error` and no `exit`.
      child.once("error", (error) => {
        if (child.pid === undefined) {
          childDone = true;
          fail(error.message, error);
          child.stdout.destroy();
          finish();
        }
      });
      running.set(child, { settled: ownership, stop });
      signal?.addEventListener("abort", abort, { once: true });
    });
  };

  const close = async (): Promise<void> => {
    closed = true;
    const settlements = [...running.values()].map(({ settled }) => settled);
    for (const command of running.values()) command.stop("the command runner closed", "SIGTERM");
    const escalate = setTimeout(() => {
      for (const command of running.values()) command.stop("the command runner closed", "SIGKILL");
    }, COMMAND_STOP_GRACE_MS);
    try {
      await Promise.all(settlements);
    } finally {
      clearTimeout(escalate);
    }
  };

  return { run, close };
}
