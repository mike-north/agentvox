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
 * with another name. Not part of `pnpm test`: it drives a real Claude Code session, Chrome and the
 * voice stand-in, like the loop itself.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireRunLock } from "./harness/run-lock.js";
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
// Short, so the bridge's socket path under the run root still fits in 104 bytes.
const parent = mkdtempSync(join(RUN_ROOT_PARENT, "vp-"));
const tmp = mkdtempSync(join(RUN_ROOT_PARENT, "vt-"));
const lock = await acquireRunLock({
  checkout: join(HERE, "../../.."),
  scenarios: ["temp-leaks proof"],
  waitMs: LOCK_WAIT_MS,
  onWait: () => {
    process.stdout.write("waiting for another call loop run to finish; one at a time\n");
  },
});
const tmpBefore = loopEntriesInTmp();
let code = 2;
try {
  // Run the loop directly: a launcher that kills it on delayed signal handling can prevent cleanup.
  const run = spawnSync(process.execPath, ["--import", "tsx", join(HERE, "run.ts"), ...(scenarios.length > 0 ? scenarios : ["what-branch-mcp"])], {
    stdio: "inherit",
    env: { ...process.env, TMPDIR: tmp, [RUN_ROOT_PARENT_ENV]: parent, VOX_E2E_SKIP_RUN_LOCK: "1" },
  });
  // A short settle first, for a process the run stopped that is still removing its own entries.
  spawnSync("sleep", [String(SETTLE_SECONDS)]);
  const strayInTmp = [...loopEntriesInTmp()].filter((name) => !tmpBefore.has(name)).map((n) => `${RUN_ROOT_PARENT}/${n}`);
  const left = [...entries(parent).map((n) => `${parent}/${n}`), ...entries(tmp).map((n) => `${tmp}/${n}`), ...strayInTmp];
  process.stdout.write(`\nrun exited ${String(run.status)}; temp entries left by the run: ${left.length === 0 ? "none" : left.join(", ")}\n`);
  code = run.status === 0 && left.length === 0 ? 0 : 1;
} finally {
  lock.release();
  rmSync(parent, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
