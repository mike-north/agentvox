/**
 * Regression for the claude guard's leftover root: the `globalSetup` makes `vox-claude-guards-*` in
 * the temp directory and its teardown removes it, but a runner told to stop with SIGINT or SIGTERM
 * skips the teardown, so an interrupted `pnpm test` left the directory behind.
 *
 * Each case runs a fixture in a separate vitest process whose `TMPDIR` is a directory of the
 * case's own, ends the run as stated and lists what that directory holds.
 *
 * @see https://nodejs.org/api/process.html#signal-events
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const VITEST = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
const FIXTURE_CONFIG = fileURLToPath(new URL("../fixtures/guard-root/vitest.config.ts", import.meta.url));

/** Prefix of the root the guard's `globalSetup` makes per run. */
const GUARD_ROOT_PREFIX = "vox-claude-guards-";

/**
 * Runs the fixture until its test is waiting, then ends the run with `signal`. Resolves to the guard roots left in the
 * run's temp directory afterwards (vitest's own scratch entries there are not the guard's).
 */
async function entriesAfter(signal: NodeJS.Signals): Promise<string[]> {
  const work = mkdtempSync(join(tmpdir(), "vox-guard-root-"));
  const scratchTmp = join(work, "tmp");
  const ready = join(work, "ready");
  mkdirSync(scratchTmp);
  const run = spawn(process.execPath, [VITEST, "run", "--config", FIXTURE_CONFIG], {
    env: { ...process.env, TMPDIR: scratchTmp, FIXTURE_READY: ready },
    stdio: "ignore",
  });
  const ended = new Promise<void>((resolve) => run.once("close", () => { resolve(); }));
  try {
    for (let i = 0; i < 400 && !existsSync(ready) && run.exitCode === null; i += 1) await new Promise((r) => setTimeout(r, 50));
    if (!existsSync(ready)) throw new Error("the fixture never started waiting");
    // The run's temp directory must hold the root while the run is up, or the case proves nothing.
    expect(readdirSync(scratchTmp).some((name) => name.startsWith(GUARD_ROOT_PREFIX))).toBe(true);
    run.kill(signal);
    await ended;
    return readdirSync(scratchTmp).filter((name) => name.startsWith(GUARD_ROOT_PREFIX));
  } finally {
    if (run.exitCode === null && run.signalCode === null) run.kill("SIGKILL");
    rmSync(work, { recursive: true, force: true });
  }
}

describe("the claude guard's per-run root (bug: left behind by an interrupted run)", { timeout: 60_000 }, () => {
  it.each(["SIGINT", "SIGTERM"] as const)("is removed when the runner is stopped by %s", async (signal) => {
    expect(await entriesAfter(signal)).toEqual([]);
  });
});
