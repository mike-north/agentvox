/**
 * Regression: a call-loop run interrupted while it waits for the run lock left its root behind,
 * because the root's removal was registered only after the lock was taken. Ctrl-C while queued
 * behind another run is the commonest way to interrupt one.
 *
 * The run is a real `e2e/run.ts` process pointed at a lock this test holds and at a run-root
 * parent of its own; it is told to stop once it says it is waiting, and the parent must be empty.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RUN_ROOT_PARENT_ENV } from "../../e2e/harness/run-root.js";
import { acquireRunLock, RUN_LOCK_PATH_ENV } from "../../e2e/harness/run-lock.js";
import { scratchDir, removeScratchDirs } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

const SERVER = resolve(import.meta.dirname, "../..");

describe("a run interrupted while waiting for the run lock (bug: root left behind)", { timeout: 60_000 }, () => {
  it.each(["SIGTERM", "SIGINT"] as const)("leaves no root after %s", async (signal) => {
    const work = scratchDir("agentvox-e2e-lockwait-");
    const lockPath = join(work, "run.lock");
    // The root is made under the parent the run is given; short, so nothing about it matters here.
    const parent = mkdtempSync(join("/tmp", "vl-"));
    const lock = await acquireRunLock({ path: lockPath, checkout: SERVER, scenarios: ["held-by-the-test"], waitMs: 1000 });
    mkdirSync(join(work, "tmp"));
    const run = spawn(process.execPath, ["--import", "tsx", join(SERVER, "e2e/run.ts"), "what-branch-mcp"], {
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

  it.each(["SIGTERM", "SIGINT"] as const)("pnpm e2e:call removes its root after %s while waiting", async (signal) => {
    const work = scratchDir("agentvox-e2e-lockwait-");
    const lockPath = join(work, "run.lock");
    const parent = mkdtempSync(join("/tmp", "vl-"));
    const lock = await acquireRunLock({ path: lockPath, checkout: SERVER, scenarios: ["held-by-the-test"], waitMs: 1000 });
    mkdirSync(join(work, "tmp"));
    // The separate group represents a terminal job: only this command and its descendants receive the signal.
    const run = spawn("pnpm", ["e2e:call", "what-branch-mcp"], {
      cwd: SERVER,
      env: { ...process.env, [RUN_LOCK_PATH_ENV]: lockPath, [RUN_ROOT_PARENT_ENV]: parent, TMPDIR: join(work, "tmp") },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    run.stdout.on("data", (c: Buffer) => (output += c.toString("utf8")));
    run.stderr.on("data", (c: Buffer) => (output += c.toString("utf8")));
    const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveEnded) => run.once("close", (code, stoppedBy) => { resolveEnded({ code, signal: stoppedBy }); }));
    try {
      for (let i = 0; i < 400 && !output.includes("waiting for") && run.exitCode === null; i += 1) await new Promise((r) => setTimeout(r, 100));
      if (!output.includes("waiting for")) throw new Error(`the run never reached the lock wait:\n${output}`);
      expect(readdirSync(parent)).toHaveLength(1);
      if (run.pid === undefined) throw new Error("the launcher has no process group");
      process.kill(-run.pid, signal);
      const stopped = await ended;
      expect(stopped.signal === signal || stopped.code === (signal === "SIGINT" ? 130 : 143)).toBe(true);
      expect(readdirSync(parent)).toEqual([]);
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      if (run.exitCode === null && run.signalCode === null && run.pid !== undefined) process.kill(-run.pid, "SIGKILL");
      lock.release();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("removes its root when signal delivery is delayed while waiting for the lock", async () => {
    const work = scratchDir("agentvox-e2e-lockwait-");
    const lockPath = join(work, "run.lock");
    const parent = mkdtempSync(join("/tmp", "vl-"));
    const lock = await acquireRunLock({ path: lockPath, checkout: SERVER, scenarios: ["held-by-the-test"], waitMs: 1000 });
    mkdirSync(join(work, "tmp"));
    const manifest = JSON.parse(readFileSync(join(SERVER, "package.json"), "utf8")) as { scripts: { "e2e:call": string } };
    // Execute the package's actual launcher without an extra shell left between it and the signal.
    const run = spawn("/bin/sh", ["-c", `exec ${manifest.scripts["e2e:call"]} what-branch-mcp`], {
      cwd: SERVER,
      env: { ...process.env, PATH: `${join(SERVER, "node_modules/.bin")}:${process.env["PATH"] ?? "/usr/bin:/bin"}`, [RUN_LOCK_PATH_ENV]: lockPath, [RUN_ROOT_PARENT_ENV]: parent, TMPDIR: join(work, "tmp") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    run.stdout.on("data", (c: Buffer) => (output += c.toString("utf8")));
    run.stderr.on("data", (c: Buffer) => (output += c.toString("utf8")));
    const ended = new Promise<void>((resolveEnded) => run.once("close", () => { resolveEnded(); }));
    let owner = 0;
    try {
      for (let i = 0; i < 400 && !output.includes("waiting for") && run.exitCode === null; i += 1) await new Promise((r) => setTimeout(r, 100));
      if (!output.includes("waiting for")) throw new Error(`the run never reached the lock wait:\n${output}`);
      const roots = readdirSync(parent);
      expect(roots).toHaveLength(1);
      const ownerInfo = JSON.parse(readFileSync(join(parent, roots[0] ?? "", "owner.json"), "utf8")) as { pid: number };
      owner = ownerInfo.pid;
      // A paused runner models a busy event loop: the signal must remain pending until it can clean up.
      process.kill(owner, "SIGSTOP");
      run.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 250));
      if (run.exitCode === null && run.signalCode === null) process.kill(owner, "SIGCONT");
      await ended;
      expect(readdirSync(parent)).toEqual([]);
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      if (run.exitCode === null && run.signalCode === null) {
        if (owner > 0) process.kill(owner, "SIGCONT");
        run.kill("SIGKILL");
      }
      lock.release();
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
