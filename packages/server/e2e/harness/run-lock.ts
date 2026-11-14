/**
 * The call loop's run lock: one `pnpm e2e:call` run at a time for this user, whichever checkout it
 * runs from.
 *
 * Every run's scratch session is a Claude Code session in the user's own config, and every run
 * checks afterwards that it changed no other project's entry in `~/.claude.json`. Two runs at once
 * add and purge entries under each other's feet, and share one machine's audio, Chrome and `say`.
 * So a run takes this lock before its first scenario and holds it to the end; a second run waits
 * for it, saying who holds it, and refuses with that holder named if it does not come free in
 * time.
 *
 * The lock is one file per user at a fixed path, `/tmp/agentvox-e2e-call-<uid>.lock`. It follows
 * neither `TMPDIR` nor `HOME`, since two shells of one user can differ in both (an agent's sandboxed
 * shell beside an hc terminal) and must still find the same lock. It holds the holder's pid, a
 * token of its own, what it is running and the directory its run directories go in. It is
 * written in full to a file of its own and then linked into place, so it never exists empty.
 * A lock whose pid is no longer running (a run killed outright) is stale and is taken over, and
 * the run that took it over is told whose it was, so it can clean up after the dead run (see
 * `run-manifest.ts`). Release removes the file only while it still holds this holder's token, so a
 * run never removes another's lock.
 *
 * What it does not cover: a run from a harness older than the lock takes no lock, which is why the
 * config check also tolerates other loop runs' entries (see `claude-traces.ts`).
 */
import { linkSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { isRunning } from "./system.js";

/**
 * Names a lock file to use instead of the per-user one. Set only by tests of the runner itself,
 * which need a lock they hold without touching a real run's.
 */
export const RUN_LOCK_PATH_ENV = "VOX_E2E_RUN_LOCK_PATH";

/** Where the lock lives: one fixed path per user, shared by every checkout's runs and every shell. */
export function defaultRunLockPath(uid: number = userInfo().uid): string {
  const named = process.env[RUN_LOCK_PATH_ENV];
  if (named !== undefined && named !== "") return named;
  return `/tmp/agentvox-e2e-call-${String(uid)}.lock`;
}

/** Who holds the lock and what they run, as written in the lock file. */
export interface RunLockHolder {
  readonly pid: number;
  readonly token: string;
  readonly startedAt: string;
  readonly checkout: string;
  readonly scenarios: readonly string[];
  /** Where the holder puts its run directories, each with its manifest; null if it named none. */
  readonly runsDir: string | null;
}

/** A lock file younger than this that cannot be read is being written; older, it is stale. */
const UNREADABLE_GRACE_MS = 5_000;

/** A held lock. */
export interface RunLock {
  readonly path: string;
  readonly holder: RunLockHolder;
  /** Removes the lock if it is still this holder's. Synchronous, so it can run on process exit. */
  release(): void;
}

/** What a run says about itself when it takes the lock. */
export interface RunLockRequest {
  readonly path?: string;
  readonly checkout: string;
  readonly scenarios: readonly string[];
  /** Where this run puts its run directories, recorded so a run taking over its lock can clean up. */
  readonly runsDir?: string;
  /** How long to wait for another run to finish before refusing. */
  readonly waitMs: number;
  readonly pollMs?: number;
  /** Abandons the wait without taking or releasing another run's lock. */
  readonly signal?: AbortSignal;
  /** Called once, when the run first finds the lock held, with who holds it. */
  readonly onWait?: (holder: RunLockHolder | null) => void;
}

/** A held lock, and the stale holders this run moved aside on the way to it (null: unreadable). */
export interface AcquiredRunLock {
  readonly lock: RunLock;
  readonly tookOverFrom: readonly (RunLockHolder | null)[];
}

/** Describes a holder for a person reading the loop's output. */
export function describeHolder(holder: RunLockHolder | null): string {
  if (holder === null) return "another call loop run";
  const what = holder.scenarios.length > 0 ? holder.scenarios.join(", ") : "every scenario";
  return `the call loop run by pid ${String(holder.pid)} (${what}, from ${holder.checkout}, since ${holder.startedAt})`;
}

/** Takes the lock, waiting up to `waitMs` for another run to finish; rejects naming the holder. */
export async function acquireRunLock(request: RunLockRequest): Promise<RunLock> {
  return (await acquireRunLockTakingOver(request)).lock;
}

/**
 * Takes the lock as {@link acquireRunLock} does, and also says whose stale locks this run moved
 * aside: the dead runs it is now responsible for cleaning up after.
 */
export async function acquireRunLockTakingOver(request: RunLockRequest): Promise<AcquiredRunLock> {
  const path = request.path ?? defaultRunLockPath();
  const holder: RunLockHolder = {
    pid: process.pid,
    token: randomBytes(8).toString("hex"),
    startedAt: new Date().toISOString(),
    checkout: request.checkout,
    scenarios: request.scenarios,
    runsDir: request.runsDir ?? null,
  };
  const tookOverFrom: (RunLockHolder | null)[] = [];
  const deadline = Date.now() + request.waitMs;
  let told = false;
  for (;;) {
    request.signal?.throwIfAborted();
    if (tryCreate(path, holder)) return { lock: held(path, holder), tookOverFrom };
    const current = readHolder(path);
    if (current.kind === "stale") {
      const taken = takeOverStale(path, current.holder);
      if (taken !== null) tookOverFrom.push(taken.holder);
      continue;
    }
    if (current.kind === "gone") continue;
    if (!told) {
      told = true;
      request.onWait?.(current.holder);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `${describeHolder(current.holder)} holds the call loop's run lock and did not finish within ${String(Math.round(request.waitMs / 1000))} s; ` +
          `run again when it has finished (if no call loop is running, remove ${path})`,
      );
    }
    await delay(request.pollMs ?? 1000, undefined, { signal: request.signal });
  }
}

function held(path: string, holder: RunLockHolder): RunLock {
  return {
    path,
    holder,
    release() {
      const current = readHolder(path);
      if (current.holder?.token !== holder.token) return;
      try {
        unlinkSync(path);
      } catch {
        // Already gone.
      }
    },
  };
}

/**
 * Creates the lock with `holder` in it; false if it already exists. The holder is written in full
 * to a file of this run's own first and then linked into place, which fails if the lock exists,
 * so the lock is never seen empty: a run taking over a stale lock cannot mistake a lock being
 * written for an unreadable one.
 */
function tryCreate(path: string, holder: RunLockHolder): boolean {
  const draft = `${path}.new-${String(process.pid)}-${randomBytes(4).toString("hex")}`;
  writeFileSync(draft, `${JSON.stringify(holder)}\n`, { flag: "wx", mode: 0o600 });
  try {
    linkSync(draft, path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    unlinkSync(draft);
  }
}

type HolderState =
  | { readonly kind: "held"; readonly holder: RunLockHolder | null }
  | { readonly kind: "stale"; readonly holder: RunLockHolder | null }
  | { readonly kind: "gone"; readonly holder: null };

/** Reads the lock: held by a running process, stale, or gone since the create failed. */
function readHolder(path: string): HolderState {
  let text: string;
  let ageMs: number;
  try {
    ageMs = Date.now() - statSync(path).mtimeMs;
    text = readFileSync(path, "utf8");
  } catch {
    return { kind: "gone", holder: null };
  }
  const holder = parseHolder(text);
  // A complete holder with an invalid PID cannot name a live process, even when the file is new.
  if (holder === "invalid-pid") return { kind: "stale", holder: null };
  if (holder === null) return ageMs > UNREADABLE_GRACE_MS ? { kind: "stale", holder: null } : { kind: "held", holder: null };
  return isRunning(holder.pid) ? { kind: "held", holder } : { kind: "stale", holder };
}

function parseHolder(text: string): RunLockHolder | "invalid-pid" | null {
  try {
    const value = JSON.parse(text) as Partial<RunLockHolder>;
    if (typeof value.token !== "string") return null;
    if (typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0) return "invalid-pid";
    return {
      pid: value.pid,
      token: value.token,
      startedAt: typeof value.startedAt === "string" ? value.startedAt : "an unknown time",
      checkout: typeof value.checkout === "string" ? value.checkout : "an unknown checkout",
      scenarios: Array.isArray(value.scenarios) ? value.scenarios.filter((s): s is string => typeof s === "string") : [],
      runsDir: typeof value.runsDir === "string" ? value.runsDir : null,
    };
  } catch {
    return null;
  }
}

/**
 * Removes a stale lock without removing a live one that replaced it meanwhile: the lock is moved
 * aside, and put back if what was moved is not the stale holder's. True when what this run moved
 * aside was a stale lock, with whose it was (null: unreadable), so this run, and no other,
 * cleans up after it; null when this run removed nothing.
 */
function takeOverStale(path: string, stale: RunLockHolder | null): { readonly holder: RunLockHolder | null } | null {
  const aside = `${path}.stale-${String(process.pid)}-${randomBytes(4).toString("hex")}`;
  try {
    renameSync(path, aside);
  } catch {
    return null; // Someone else moved or removed it first.
  }
  let moved: RunLockHolder | null = null;
  try {
    const parsed = parseHolder(readFileSync(aside, "utf8"));
    moved = parsed === "invalid-pid" ? null : parsed;
  } catch {
    moved = null;
  }
  const replaced = moved !== null && moved.token !== stale?.token && isRunning(moved.pid);
  if (replaced) {
    try {
      linkSync(aside, path);
    } catch {
      // A third run took the lock in that instant; the one moved aside keeps running unlocked.
    }
  }
  try {
    unlinkSync(aside);
  } catch {
    // Already gone.
  }
  return replaced ? null : { holder: moved };
}
