/**
 * Whether the bound Claude Code session can still be reached through the inbox socket it was bound
 * by. Binding checks a socket once; this module keeps checking it for as long as it is watched, so
 * the companion page's session node can say "connected" only while that is true. A socket that is
 * gone does not by itself mean the session has ended: a resumed session runs in a new process
 * with a new socket, and following it there is the adapter's job (`adapter.ts`).
 *
 * A session counts as reachable while its inbox socket file exists and, when the socket's name
 * carries the owning pid (`<pid>.sock`), that process is still running. Neither check sends
 * anything to the session: the socket is only looked at, never connected to.
 *
 * Not responsible for what Claude is doing in the session (the delegation router knows that), or
 * for whether hooks report in (the server tracks that separately).
 */
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { pidFromSocketPath } from "./sessions.js";

/** How often a bound session is rechecked. Cheap (one `stat`, one signal-0 probe), so short. */
export const PRESENCE_CHECK_INTERVAL_MS = 3000;

/** The two observations a presence check rests on; real system calls unless a test swaps them. */
export interface PresenceProbe {
  /** Whether a process with this pid is running. */
  processAlive(pid: number): boolean;
  /** Whether a file exists at this path. */
  socketExists(path: string): Promise<boolean>;
}

/**
 * True when `pid` names a running process. Signal 0 checks without delivering anything; EPERM
 * means the process exists but belongs to someone else, which still counts as running.
 */
export function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function socketExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** The probe backed by the operating system. */
export const SYSTEM_PROBE: PresenceProbe = { processAlive, socketExists };

/** Whether the session owning `socketPath` is reachable right now; see the module comment. */
export async function isSessionReachable(socketPath: string, probe: PresenceProbe = SYSTEM_PROBE): Promise<boolean> {
  const pid = pidFromSocketPath(socketPath);
  const name = basename(socketPath);
  // Invalid numeric names cannot identify an owner. A custom name ending in zero retains the
  // socket-only result: probing PID 0 would only find this process's own group.
  const suffix = /(\d+)\.sock$/.exec(name);
  if (pid === null && (/^-?\d+\.sock$/.test(name) || (suffix !== null && Number(suffix[1]) !== 0))) return false;
  if (pid !== null && !probe.processAlive(pid)) return false;
  return probe.socketExists(socketPath);
}

/** Options for {@link watchSessionPresence}. */
export interface WatchPresenceOptions {
  readonly probe?: PresenceProbe;
  readonly intervalMs?: number;
}

/**
 * Checks the session owning `socketPath` now and then every interval, calling `onChange` with
 * the new answer whenever it differs from the last one. The first answer is compared against
 * "reachable", the state a fresh bind starts in. Returns a function that stops the watch; no
 * `onChange` call happens after it, even for a check already in flight.
 */
export function watchSessionPresence(
  socketPath: string,
  onChange: (reachable: boolean) => void,
  options: WatchPresenceOptions = {},
): () => void {
  const probe = options.probe ?? SYSTEM_PROBE;
  let last = true;
  let stopped = false;
  let checking = false;
  const check = async (): Promise<void> => {
    // A slow check is not stacked under the next tick; the next tick simply checks again.
    if (checking) return;
    checking = true;
    try {
      const reachable = await isSessionReachable(socketPath, probe).catch(() => false);
      if (stopped || reachable === last) return;
      last = reachable;
      onChange(reachable);
    } finally {
      checking = false;
    }
  };
  void check();
  const timer = setInterval(() => {
    void check();
  }, options.intervalMs ?? PRESENCE_CHECK_INTERVAL_MS);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
