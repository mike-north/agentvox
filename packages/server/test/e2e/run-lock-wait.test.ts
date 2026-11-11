/**
 * Regression: a call-loop run interrupted while it waits for the run lock left its root behind,
 * because the root's removal was registered only after the lock was taken. Ctrl-C while queued
 * behind another run is the commonest way to interrupt one.
 *
 * The run is a real `e2e/run.ts` process pointed at a lock this test holds and at a run-root
 * parent of its own; it is told to stop once it says it is waiting, and the parent must be empty.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RUN_ROOT_PARENT_ENV } from "../../e2e/harness/run-root.js";
import { acquireRunLock, RUN_LOCK_PATH_ENV } from "../../e2e/harness/run-lock.js";
import { scratchDir, removeScratchDirs } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

const SERVER = resolve(import.meta.dirname, "../..");
const TSX = join(SERVER, "node_modules/tsx/dist/cli.mjs");

describe("a run interrupted while waiting for the run lock (bug: root left behind)", { timeout: 60_000 }, () => {
  it.each(["SIGTERM", "SIGINT"] as const)("leaves no root after %s", async (signal) => {
    const work = scratchDir("agentvox-e2e-lockwait-");
    const lockPath = join(work, "run.lock");
    // The root is made under the parent the run is given; short, so nothing about it matters here.
    const parent = mkdtempSync(join("/tmp", "vl-"));
    const lock = await acquireRunLock({ path: lockPath, checkout: SERVER, scenarios: ["held-by-the-test"], waitMs: 1000 });
    mkdirSync(join(work, "tmp"));
    const run = spawn(process.execPath, [TSX, join(SERVER, "e2e/run.ts"), "what-branch-mcp"], {
      env: { ...process.env, [RUN_LOCK_PATH_ENV]: lockPath, [RUN_ROOT_PARENT_ENV]: parent, TMPDIR: join(work, "tmp") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    run.stdout.on("data", (c: Buffer) => (output += c.toString("utf8")));
    run.stderr.on("data", (c: Buffer) => (output += c.toString("utf8")));
    const ended = new Promise<void>((resolveEnded) => run.once("close", () => { resolveEnded(); }));
    try {
      for (let i = 0; i < 400 && !output.includes("waiting for") && run.exitCode === null; i += 1) await new Promise((r) => setTimeout(r, 100));
      if (!output.includes("waiting for")) throw new Error(`the run never reached the lock wait:\n${output}`);
      // The root exists while it waits, or the case proves nothing.
      expect(readdirSync(parent).length).toBe(1);
      run.kill(signal);
      await ended;
      expect(readdirSync(parent)).toEqual([]);
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      if (run.exitCode === null && run.signalCode === null) run.kill("SIGKILL");
      lock.release();
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
