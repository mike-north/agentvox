/**
 * The loop's small dealings with the machine: a free test port, the request audio, whether a
 * process still runs, and running a command to completion. Each keeps to what the run itself owns.
 */
import { execFile, type ChildProcess } from "node:child_process";
import { createServer, connect } from "node:net";
import { promisify } from "node:util";
import { LIVE_BRIDGE_PORT } from "./bridge.js";
import { childEnv } from "./child-env.js";
export { isRunning } from "../../src/util/process-liveness.js";

const run = promisify(execFile);

/** How long a command the loop runs may take before it is killed; none of them runs near this long. */
export const EXEC_TIMEOUT_MS = 60_000;

/** The commands {@link exec} has running now, each with what it runs, so an abandoned run can kill them by pid. */
const running = new Map<ChildProcess, string>();
/** Why {@link exec} starts no more commands, once an abandoned run's teardown is over; null until then. */
let refusing: string | null = null;
/** Those {@link killRunningCommands} killed, so their failure says why rather than "timed out". */
const killedByRun = new WeakSet<ChildProcess>();

/**
 * Runs `file` with `args` and returns its stdout; rejects with its stderr on a non-zero exit.
 * A command still running after `timeoutMs` is killed and the rejection names it, so a hung
 * child fails the step that awaits it. Each command counts as running (for
 * {@link killRunningCommands}) until it exits. Git repository context is removed even when
 * a caller supplies its own environment.
 */
export async function exec(
  file: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<string> {
  const { timeoutMs = EXEC_TIMEOUT_MS, env, ...rest } = opts;
  const what = `${file} ${args.slice(0, 2).join(" ")}`;
  if (refusing !== null) throw new Error(`${what} was not started: ${refusing}`);
  const pending = run(file, [...args], { ...rest, env: childEnv(env), maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL" });
  const child = pending.child;
  running.set(child, what);
  try {
    const { stdout } = await pending;
    return stdout;
  } catch (err) {
    if (killedByRun.has(child)) throw new Error(`${what} was killed: the run was abandoned`);
    if ((err as { killed?: boolean }).killed === true) throw new Error(`${what} timed out after ${String(timeoutMs)} ms and was killed`);
    throw err;
  } finally {
    running.delete(child);
  }
}

/** How a command {@link execOutcome} ran ended: its exit status and both outputs. */
export interface CommandOutcome {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs `file` with `args` like {@link exec}, but answers with the exit status and both outputs
 * whatever the status, for a step whose exit status and stderr are themselves the evidence. A
 * command that is killed (timed out, or the run abandoned) still rejects, naming why.
 */
export async function execOutcome(
  file: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<CommandOutcome> {
  const { timeoutMs = EXEC_TIMEOUT_MS, ...rest } = opts;
  const what = `${file} ${args.slice(0, 2).join(" ")}`;
  if (refusing !== null) throw new Error(`${what} was not started: ${refusing}`);
  const pending = run(file, [...args], { ...rest, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL" });
  const child = pending.child;
  running.set(child, what);
  try {
    const { stdout, stderr } = await pending;
    return { code: 0, stdout, stderr };
  } catch (err) {
    if (killedByRun.has(child)) throw new Error(`${what} was killed: the run was abandoned`);
    const failed = err as { killed?: boolean; code?: unknown; stdout?: unknown; stderr?: unknown };
    if (failed.killed === true) throw new Error(`${what} timed out after ${String(timeoutMs)} ms and was killed`);
    if (typeof failed.code !== "number") throw err;
    return { code: failed.code, stdout: typeof failed.stdout === "string" ? failed.stdout : "", stderr: typeof failed.stderr === "string" ? failed.stderr : "" };
  } finally {
    running.delete(child);
  }
}

/**
 * Kills (SIGKILL, by pid) every command {@link exec} still has running, for a run that has been
 * abandoned: their timers would die with the process and leave them behind. With `refuseNew`
 * (once the run's teardown is over), {@link exec} also starts no command from then on, so the
 * abandoned work cannot start one between this kill and the exit. Returns each as
 * `pid <n> (<command>)`.
 */
export function killRunningCommands(opts: { refuseNew?: boolean } = {}): string[] {
  if (opts.refuseNew === true) refusing = "the run was abandoned";
  const killed: string[] = [];
  for (const [child, what] of running) {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) continue;
    killedByRun.add(child);
    child.kill("SIGKILL");
    killed.push(`pid ${String(child.pid)} (${what})`);
  }
  return killed;
}

/**
 * The directory the person ran the command from, which relative paths they typed are relative to.
 * pnpm runs a package script in the package's own directory and records the invoking directory in
 * `INIT_CWD`.
 *
 * @see https://pnpm.io/cli/run#differences-with-npm-run (INIT_CWD)
 */
export function invocationDir(env: NodeJS.ProcessEnv, cwd: string): string {
  const init = env["INIT_CWD"];
  return init !== undefined && init !== "" ? init : cwd;
}

/** The scratch repository's empty commit records the identity supplied by the caller. */
export function scratchCommitArgs(author: string): string[] {
  return ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "--author", author, "--quiet", "--allow-empty", "-m", "call loop session"];
}

/**
 * The `pgrep` options that print each match's pid and full command line. BSD `pgrep` (macOS)
 * prints the full argument list for `-l` only together with `-f`; procps-ng `pgrep` (Linux) prints
 * just the process name for `-l`, whatever `-f` says, and the full command line for `-a`, which on
 * macOS means something else (include ancestors).
 *
 * @see https://man.freebsd.org/cgi/man.cgi?query=pgrep (BSD: `-l`, `-f`, `-a`)
 * @see https://man7.org/linux/man-pages/man1/pgrep.1.html (procps-ng: `-l`, `-a`)
 */
export function pgrepFullCommandArgs(platform: NodeJS.Platform): string[] {
  return platform === "linux" ? ["-a"] : ["-lf"];
}

/**
 * The processes in process group `pgid` with their full command lines, as `pgrep -g <pgid>` lists
 * them with `pgrepFullCommandArgs`; none when the group is empty. `pgrep`, not `ps`: macOS's `ps`
 * is setuid, and a sandboxed process (the test runner, under the kernel rule) may not run setuid
 * programs.
 */
export async function processGroupMembers(pgid: number): Promise<{ pid: number; command: string }[]> {
  let out = "";
  try {
    out = await exec("/usr/bin/pgrep", ["-g", String(pgid), ...pgrepFullCommandArgs(process.platform)]);
  } catch (err) {
    // pgrep exits 1 when nothing matches.
    if ((err as { code?: unknown }).code !== 1) throw err;
  }
  return out.split("\n").flatMap((line) => {
    const m = /^(\d+) (.*)$/.exec(line);
    return m === null ? [] : [{ pid: Number(m[1]), command: m[2] ?? "" }];
  });
}

/** Whether something accepts connections on `127.0.0.1:port`. */
export function portAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      resolve(false);
    });
  });
}

/**
 * A loopback port nothing listens on: one the OS hands out for port 0, released, and checked
 * again with a connect that must be refused. Never the live bridge's port.
 */
export async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const chosen = typeof address === "object" && address !== null ? address.port : 0;
        server.close(() => {
          resolve(chosen);
        });
      });
    });
    if (port !== 0 && port !== LIVE_BRIDGE_PORT && !(await portAnswers(port))) return port;
  }
  throw new Error("no free test port found");
}

/** A loopback listener of the run's own that counts the connections made to it and answers none. */
export interface CountingListener {
  readonly port: number;
  connections(): number;
  close(): Promise<void>;
}

/** Listens on a free loopback port (never 7331), counting connections and closing each at once. */
export async function countingListener(): Promise<CountingListener> {
  const port = await freePort();
  let count = 0;
  const server = createServer((socket) => {
    count += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve();
    });
  });
  return {
    port,
    connections: () => count,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** A Unix-socket listener of the run's own that counts the connections made to it and answers none. */
export interface CountingSocket {
  readonly path: string;
  connections(): number;
  close(): Promise<void>;
}

/** Listens on the Unix socket `path`, counting connections and closing each at once. */
export async function countingSocket(path: string): Promise<CountingSocket> {
  let count = 0;
  const server = createServer((socket) => {
    count += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      resolve();
    });
  });
  return {
    path,
    connections: () => count,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

/**
 * Writes `text` as speech to `wav` (48 kHz 16-bit mono PCM, what Chrome's fake capture reads),
 * with macOS `say` and `afconvert`. The words start after a pause long enough for the voice
 * model's own greeting, and a long silence follows: Chrome loops the file, and a real model must
 * hear the request once per call, not again every few seconds.
 */
export async function synthesizeSpeech(text: string, aiff: string, wav: string, leadMs: number): Promise<void> {
  await exec("say", ["-o", aiff, `[[slnc ${String(leadMs)}]] ${text} [[slnc 120000]]`]);
  await exec("afconvert", ["-f", "WAVE", "-d", "LEI16@48000", "-c", "1", aiff, wav]);
}

/**
 * Writes `text` as a short clip of speech to `wav`, with no silence before or after it: a line a
 * scenario plays into a page's silent microphone at a moment of its choosing, rather than a
 * recording Chrome loops. 24 kHz keeps the clip small enough to hand the page whole.
 */
export async function synthesizeClip(text: string, aiff: string, wav: string): Promise<void> {
  await exec("say", ["-o", aiff, text]);
  await exec("afconvert", ["-f", "WAVE", "-d", "LEI16@24000", "-c", "1", aiff, wav]);
}
