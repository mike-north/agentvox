/**
 * `pnpm e2e:temp-leaks [scenario...]`: proves a call-loop run leaves no temporary directory behind
 * in the places it can create one.
 *
 * Runs `pnpm e2e:call` (Tier A, `what-branch-mcp` unless scenarios are named) with a run-root
 * parent and a `TMPDIR` that are fresh, empty directories made for the proof, and lists what
 * either holds afterwards. It also lists the entries that carry the harness's own prefixes in
 * `/tmp` (`agentvox-e2e-*`, `vox-e2e-*`) that were not there before, which catches a directory
 * made straight in `/tmp` by a hard-coded path. Counting directories nobody else writes to is what
 * makes the answer exact where other sessions use `/tmp` and `$TMPDIR` too. The proof takes the
 * machine-wide run lock itself, waiting for any other run like any other caller, and runs the loop
 * unlocked beneath it (`VOX_E2E_SKIP_RUN_LOCK`), so no other run can be adding entries to `/tmp`
 * between its two readings.
 *
 * Passes when the run exits 0 and all of that is empty. Does not see a directory made elsewhere
 * with another name. Non-passing evidence is deliberately kept under the local report directory,
 * outside these temporary locations; it does not waive either the run's outcome or this proof.
 * Not part of `pnpm test`: it drives a real Claude Code session, Chrome and the
 * voice stand-in, like the loop itself.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate as yieldToSignals, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { acquireRunLock, type RunLock } from "./harness/run-lock.js";
import { RUN_ROOT_PARENT, RUN_ROOT_PARENT_ENV } from "./harness/run-root.js";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Directories the program runners keep in `TMPDIR` for every TypeScript program and share between runs. */
const SHARED_CACHES = /^(tsx-\d+|node-compile-cache)$/;

/** What `dir` holds, by name, except {@link SHARED_CACHES}. */
function entries(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => !SHARED_CACHES.test(name))
    .sort();
}

/**
 * Prefixes of what the loop's harness names the directories it makes straight in `/tmp`
 * (`agentvox-e2e-*` roots and homes, `vox-e2e-*` scenario directories). The per-user run lock,
 * `agentvox-e2e-call-<uid>.lock`, is fixed by design and not a leak.
 */
const TMP_PREFIXES = ["agentvox-e2e-", "vox-e2e-"] as const;
/** How long to wait after the run, before `/tmp` is read for the last time. */
const SETTLE_SECONDS = 2;

/** How long the proof waits for another run to finish before giving up. */
const LOCK_WAIT_MS = 15 * 60_000;
const RUN_LOCK_FILE = /^agentvox-e2e-call-\d+\.lock$/;

/** The loop's entries in `/tmp` right now. */
function loopEntriesInTmp(): Set<string> {
  return new Set(readdirSync(RUN_ROOT_PARENT).filter((name) => TMP_PREFIXES.some((p) => name.startsWith(p)) && !RUN_LOCK_FILE.test(name)));
}

const scenarios = process.argv.slice(2);
const abort = new AbortController();
let interruption: "SIGINT" | "SIGTERM" | null = null;
/** An interrupt stops the lock wait and lets the common cleanup remove only what this proof owns. */
function interrupt(signal: "SIGINT" | "SIGTERM"): void {
  if (interruption !== null) return;
  interruption = signal;
  abort.abort();
}
/** An interrupted proof reports the shell's conventional status for the signal it received. */
function exitCode(result: number): number {
  return interruption === "SIGINT" ? 130 : interruption === "SIGTERM" ? 143 : result;
}
process.on("SIGINT", () => { interrupt("SIGINT"); });
process.on("SIGTERM", () => { interrupt("SIGTERM"); });
let parent: string | null = null;
let tmp: string | null = null;
let lock: RunLock | null = null;
let code = 2;
try {
  // Short, so the bridge's socket path under the run root still fits in 104 bytes.
  parent = mkdtempSync(join(RUN_ROOT_PARENT, "vp-"));
  tmp = mkdtempSync(join(RUN_ROOT_PARENT, "vt-"));
  const proofParent = parent;
  const proofTmp = tmp;
  lock = await acquireRunLock({
    checkout: join(HERE, "../../.."),
    scenarios: ["temp-leaks proof"],
    waitMs: LOCK_WAIT_MS,
    signal: abort.signal,
    onWait: () => {
      process.stdout.write("waiting for another call loop run to finish; one at a time\n");
    },
  });
  abort.signal.throwIfAborted();
  const tmpBefore = loopEntriesInTmp();
  // The terminal signals the child in the same process group. spawnSync blocks this handler until
  // the child exits, so yield afterwards before examining its output or deleting its directories.
  const run = spawnSync(process.execPath, ["--import", "tsx", join(HERE, "run.ts"), ...(scenarios.length > 0 ? scenarios : ["what-branch-mcp"])], {
    stdio: "inherit",
    env: { ...process.env, TMPDIR: proofTmp, [RUN_ROOT_PARENT_ENV]: proofParent, VOX_E2E_SKIP_RUN_LOCK: "1" },
  });
  await yieldToSignals();
  abort.signal.throwIfAborted();
  // A short settle allows processes stopped by the run to remove their own entries.
  await delay(SETTLE_SECONDS * 1000, undefined, { signal: abort.signal });
  const strayInTmp = [...loopEntriesInTmp()].filter((name) => !tmpBefore.has(name)).map((name) => `${RUN_ROOT_PARENT}/${name}`);
  const left = [...entries(proofParent).map((name) => `${proofParent}/${name}`), ...entries(proofTmp).map((name) => `${proofTmp}/${name}`), ...strayInTmp];
  process.stdout.write(`\nrun exited ${String(run.status)}; temp entries left by the run: ${left.length === 0 ? "none" : left.join(", ")}\n`);
  code = run.status === 0 && left.length === 0 ? 0 : 1;
} catch (err) {
  if (!abort.signal.aborted) throw err;
} finally {
  lock?.release();
  if (parent !== null) rmSync(parent, { recursive: true, force: true });
  if (tmp !== null) rmSync(tmp, { recursive: true, force: true });
}
await yieldToSignals();
process.exit(exitCode(code));
