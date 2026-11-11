/**
 * Long-lived processes a test starts (a real `vox start` bridge above all) are owned by the test
 * worker, not by the test body, and never outlive the worker.
 *
 * A test body that stops its bridge in `finally` is not enough. A test that times out is abandoned
 * mid-await, so its `finally` may never run; and when a file ends, vitest's pool stops the worker
 * with SIGTERM, which by Node's default ends the process without running any cleanup. A bridge
 * still up at that moment is re-parented to launchd and keeps listening for hours. The same
 * happens when the runner itself is interrupted or killed.
 *
 * So every owned child is registered here, and the worker reaps whatever is still running:
 *
 * - after each test (`reapOwnedChildren`, wired as an `afterEach` by `reap-owned-children.ts`):
 *   SIGTERM, so a bridge shuts down cleanly and removes its socket, then SIGKILL after a grace;
 * - when the worker is told to stop (SIGTERM, SIGINT, SIGHUP), when its runner goes away (the IPC
 *   channel disconnects), and when it exits for any other reason.
 *
 * A child stays in the worker's process group, so a signal sent to the whole run's group (an
 * agent's command timeout, Ctrl-C) still reaches it directly. Only pids registered here, and
 * bridges this worker spawned itself without registering them (`stopUnownedBridges`), are ever
 * signalled; nothing is killed by port, and nothing another process started is touched.
 *
 * Not covered: a SIGKILL sent to the worker alone, which no code in the worker can observe.
 */
import { spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

/** How long a child gets to exit after SIGTERM, between tests, before it is killed. */
const TERM_GRACE_MS = 3_000;
/**
 * How long a child gets after SIGTERM when the worker itself is stopping. Shorter than the
 * pool's own SIGKILL of the worker (one second in tinypool), so the follow-up SIGKILL is sent.
 */
const STOPPING_GRACE_MS = 600;

/** One process the worker owns: how to find its pid now, and whether it is still running. */
interface Owned {
  /** The process id, or undefined while it is not yet known (a pid file not yet written). */
  pid(): number | undefined;
  /** Whether the process is still running. */
  running(): boolean;
}

const owned = new Set<Owned>();

/** Whether a process with this id exists (signal 0 checks without signalling). */
function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH: gone. EPERM: the pid now belongs to another user, so it is not the process we started.
    return false;
  }
}

/**
 * Registers `child` with the worker, which stops it after the current test and whenever the
 * worker stops. Returns the same child, so a spawn reads `const bridge = own(spawn(...))`.
 */
export function own<T extends ChildProcess>(child: T): T {
  owned.add({
    pid: () => child.pid,
    running: () => child.pid !== undefined && child.exitCode === null && child.signalCode === null,
  });
  return child;
}

/**
 * Registers a process the test did not spawn directly (one a script it ran started in the
 * background) by the file its pid is written to. The file is read when the reaper runs.
 */
export function ownPidFile(path: string): void {
  const pid = (): number | undefined => {
    if (!existsSync(path)) return undefined;
    const value = Number(readFileSync(path, "utf8").trim());
    return Number.isInteger(value) && value > 0 ? value : undefined;
  };
  owned.add({
    pid,
    running: () => {
      const id = pid();
      return id !== undefined && exists(id);
    },
  });
}

/** Sends `signal` to every owned process still running; one that has just gone is skipped. */
function signalAll(signal: NodeJS.Signals): void {
  for (const entry of owned) {
    const pid = entry.pid();
    if (pid === undefined || !entry.running()) continue;
    try {
      process.kill(pid, signal);
    } catch {
      // Exited between the check and the signal.
    }
  }
}

/** Resolves once no owned process is running, or after `ms`. */
async function settle(ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while ([...owned].some((entry) => entry.running()) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Stops every owned process still running (SIGTERM, then SIGKILL after `graceMs`) and forgets
 * them all. Resolves once they have exited.
 */
export async function reapOwnedChildren(graceMs = TERM_GRACE_MS): Promise<void> {
  signalAll("SIGTERM");
  await settle(graceMs);
  signalAll("SIGKILL");
  await settle(1_000);
  owned.clear();
}

/**
 * A `vox start` command line, as `bin/vox` (which execs node on `dist/cli.js`), a test's
 * `node <bundle>/dist/cli.js start` or a direct `node --import tsx src/cli.ts start` leaves it.
 */
const BRIDGE_COMMAND = String.raw`cli\.[jt]s start( |$)`;

/**
 * Stops every bridge this worker spawned directly but never registered with {@link own}, and
 * returns their pids. Only the worker's own children are looked at, so nothing another run
 * started is touched. `pgrep` lists only; it exits 1, with no output, when nothing matches.
 */
export function stopUnownedBridges(): number[] {
  // Most tests leave no child running; a live spawned child holds a ProcessWrap handle.
  if (!process.getActiveResourcesInfo().includes("ProcessWrap")) return [];
  const found = spawnSync("pgrep", ["-P", String(process.pid), "-f", BRIDGE_COMMAND], { encoding: "utf8" });
  if (found.error !== undefined) throw found.error;
  const pids = found.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map(Number);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  return pids;
}

/** The signals that ask a worker to stop: the pool's terminate, Ctrl-C, a closed terminal. */
const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

let installed = false;

/**
 * Makes the worker reap its owned processes on every way it stops: a stop signal, its runner
 * going away, and exit. Idempotent, so every test file's setup can call it.
 */
export function installWorkerReaper(): void {
  if (installed) return;
  installed = true;
  let stopping = false;
  /**
   * Ends the worker by `signal`'s default action. A listener cancels that default, and vitest
   * replaces `process.exit` in its workers, so the worker drops the listeners and signals itself.
   */
  const terminate = (signal: NodeJS.Signals): void => {
    for (const name of STOP_SIGNALS) process.removeAllListeners(name);
    process.kill(process.pid, signal);
  };
  /** Reaps, then ends the worker; a second request while reaping ends it at once. */
  const stopOn = (signal: NodeJS.Signals): void => {
    if (stopping) {
      signalAll("SIGKILL");
      terminate(signal);
      return;
    }
    stopping = true;
    void reapOwnedChildren(STOPPING_GRACE_MS).finally(() => {
      terminate(signal);
    });
  };
  for (const signal of STOP_SIGNALS) process.on(signal, () => { stopOn(signal); });
  // The runner went away (killed, even by SIGKILL): nobody will read this worker's results, and
  // left alone it lingers, re-parented to launchd.
  process.on("disconnect", () => { stopOn("SIGTERM"); });
  // Any other exit, including an uncaught error: only synchronous work runs here.
  process.on("exit", () => { signalAll("SIGKILL"); });
}
