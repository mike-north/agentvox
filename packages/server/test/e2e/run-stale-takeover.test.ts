/**
 * Regression: a `--keep` run killed outright leaves a stale lock naming its root; the run that
 * took the lock over removed that root by name without looking at the `kept` marker, so the kept
 * run was lost.
 *
 * The run is a real `e2e/run.ts` process given a stale lock (its holder's pid is not running) that
 * names a root of the test's making; it is stopped once it has reported what it did to the root.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RUN_LOCK_PATH_ENV } from "../../e2e/harness/run-lock.js";
import { markRunRootKept, RUN_ROOT_PARENT_ENV, RUN_ROOT_PREFIX } from "../../e2e/harness/run-root.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

const SERVER = resolve(import.meta.dirname, "../..");
const TSX = join(SERVER, "node_modules/tsx/dist/cli.mjs");
/** A pid no process has. */
const DEAD_PID = 999_999_001;

/** Takes over a stale lock naming a root (kept or not), and resolves to whether the root survived. */
async function rootSurvivesTakeover(kept: boolean): Promise<boolean> {
  const work = scratchDir("agentvox-e2e-takeover-");
  const staleRoot = join(work, `${RUN_ROOT_PREFIX}dead`);
  mkdirSync(staleRoot);
  writeFileSync(join(staleRoot, "owner.json"), JSON.stringify({ pid: DEAD_PID }));
  if (kept) markRunRootKept(staleRoot);
  const lockPath = join(work, "run.lock");
  const holder = { pid: DEAD_PID, token: "dead", startedAt: "2026-11-10T00:00:00.000Z", checkout: SERVER, scenarios: ["what-branch-mcp"], runsDir: staleRoot };
  writeFileSync(lockPath, `${JSON.stringify(holder)}\n`);
  // Short, so the run's own root under it keeps the bridge's socket path within 104 bytes.
  const parent = mkdtempSync(join("/tmp", "vs-"));
  const run = spawn(process.execPath, [TSX, join(SERVER, "e2e/run.ts"), "what-branch-mcp"], {
    env: { ...process.env, [RUN_LOCK_PATH_ENV]: lockPath, [RUN_ROOT_PARENT_ENV]: parent, TMPDIR: join(work) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  run.stdout.on("data", (c: Buffer) => (output += c.toString("utf8")));
  run.stderr.on("data", (c: Buffer) => (output += c.toString("utf8")));
  const ended = new Promise<void>((resolveEnded) => run.once("close", () => { resolveEnded(); }));
  try {
    for (let i = 0; i < 600 && !/(removed|left) its runs directory/.test(output) && run.exitCode === null; i += 1) await new Promise((r) => setTimeout(r, 100));
    if (!/(removed|left) its runs directory/.test(output)) throw new Error(`the run never reported on the stale root:\n${output}`);
    run.kill("SIGTERM");
    await ended;
    return existsSync(staleRoot);
  } finally {
    if (run.exitCode === null && run.signalCode === null) run.kill("SIGKILL");
    rmSync(parent, { recursive: true, force: true });
  }
}

describe("taking over the stale lock of a killed run", { timeout: 60_000 }, () => {
  it("keeps the root of a run that was started with --keep (bug: removed by name)", async () => {
    expect(await rootSurvivesTakeover(true)).toBe(true);
  });

  it("removes the root of a run that was not kept", async () => {
    expect(await rootSurvivesTakeover(false)).toBe(false);
  });
});
