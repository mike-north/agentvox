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
 * The lock is a file created exclusively in the user's temporary directory, holding the holder's
 * pid, a token of its own and what it is running. A lock whose pid is no longer running (a run
 * killed outright) is stale and is taken over. Release removes the file only while it still holds
 * this holder's token, so a run never removes another's lock.
 *
 * What it does not cover: a run from a harness older than the lock takes no lock, which is why the
 * config check also tolerates other loop runs' entries (see `claude-traces.ts`).
 */
import { linkSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync, closeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRunning } from "./system.js";

/** Where the lock lives: the user's temporary directory, shared by every checkout's runs. */
export function defaultRunLockPath(): string {
  return join(tmpdir(), "agentvox-e2e-call.lock");
}

/** Who holds the lock and what they run, as written in the lock file. */
export interface RunLockHolder {
  readonly pid: number;
  readonly token: string;
  readonly startedAt: string;
  readonly checkout: string;
  readonly scenarios: readonly string[];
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
  /** How long to wait for another run to finish before refusing. */
  readonly waitMs: number;
  readonly pollMs?: number;
  /** Called once, when the run first finds the lock held, with who holds it. */
  readonly onWait?: (holder: RunLockHolder | null) => void;
}

/** Describes a holder for a person reading the loop's output. */
export function describeHolder(holder: RunLockHolder | null): string {
  if (holder === null) return "another call loop run";
  const what = holder.scenarios.length > 0 ? holder.scenarios.join(", ") : "every scenario";
  return `the call loop run by pid ${String(holder.pid)} (${what}, from ${holder.checkout}, since ${holder.startedAt})`;
}

/** Takes the lock, waiting up to `waitMs` for another run to finish; rejects naming the holder. */
export async function acquireRunLock(request: RunLockRequest): Promise<RunLock> {
  const path = request.path ?? defaultRunLockPath();
  const holder: RunLockHolder = {
    pid: process.pid,
    token: randomBytes(8).toString("hex"),
    startedAt: new Date().toISOString(),
    checkout: request.checkout,
    scenarios: request.scenarios,
  };
  const deadline = Date.now() + request.waitMs;
  let told = false;
  for (;;) {
    if (tryCreate(path, holder)) return held(path, holder);
    const current = readHolder(path);
    if (current.kind === "stale") {
      takeOverStale(path, current.holder);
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
    await new Promise((r) => setTimeout(r, request.pollMs ?? 1000));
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

/** Creates the lock file exclusively with `holder` in it; false if it already exists. */
function tryCreate(path: string, holder: RunLockHolder): boolean {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    writeSync(fd, `${JSON.stringify(holder)}\n`);
  } finally {
    closeSync(fd);
  }
  return true;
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
  if (holder === null) return ageMs > UNREADABLE_GRACE_MS ? { kind: "stale", holder: null } : { kind: "held", holder: null };
  return isRunning(holder.pid) ? { kind: "held", holder } : { kind: "stale", holder };
}

function parseHolder(text: string): RunLockHolder | null {
  try {
    const value = JSON.parse(text) as Partial<RunLockHolder>;
    if (typeof value.pid !== "number" || typeof value.token !== "string") return null;
    return {
      pid: value.pid,
      token: value.token,
      startedAt: typeof value.startedAt === "string" ? value.startedAt : "an unknown time",
      checkout: typeof value.checkout === "string" ? value.checkout : "an unknown checkout",
      scenarios: Array.isArray(value.scenarios) ? value.scenarios.filter((s): s is string => typeof s === "string") : [],
    };
  } catch {
    return null;
  }
}

/**
 * Removes a stale lock without removing a live one that replaced it meanwhile: the lock is moved
 * aside, and put back if what was moved is not the stale holder's.
 */
function takeOverStale(path: string, stale: RunLockHolder | null): void {
  const aside = `${path}.stale-${String(process.pid)}-${randomBytes(4).toString("hex")}`;
  try {
    renameSync(path, aside);
  } catch {
    return; // Someone else moved or removed it first.
  }
  let moved: RunLockHolder | null = null;
  try {
    moved = parseHolder(readFileSync(aside, "utf8"));
  } catch {
    moved = null;
  }
  if (moved !== null && moved.token !== stale?.token && isRunning(moved.pid)) {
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
}
