/**
 * The temporary-file proof owns two directories even while it waits for another run's lock.
 * Interrupting it must remove both without releasing the other run's lock.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { acquireRunLock, RUN_LOCK_PATH_ENV } from "../../e2e/harness/run-lock.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

afterAll(removeScratchDirs);
const SERVER = resolve(import.meta.dirname, "../..");

describe("interrupting the temporary-file proof", { timeout: 60_000 }, () => {
  it.each([
    ["SIGTERM", "pnpm"], ["SIGINT", "pnpm"], ["SIGTERM", "direct"], ["SIGINT", "direct"],
  ] as const)("cleans up after %s through %s while waiting for the lock", async (signal, launcher) => {
    const work = scratchDir("vox-proof-interrupt-");
    const parent = join(work, "proof-dirs");
    mkdirSync(parent);
    const lockPath = join(work, "run.lock");
    const lock = await acquireRunLock({ path: lockPath, checkout: SERVER, scenarios: ["held-by-the-test"], waitMs: 1000 });
    const preload = join(work, "redirect-proof-dirs.mjs");
    // Redirect only this proof's two mkdtemp prefixes, so the test can identify its own directories.
    writeFileSync(preload, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; import path from "node:path";
const original = fs.mkdtempSync;
fs.mkdtempSync = function (prefix, options) {
  const name = String(prefix);
  return original.call(this, name === "/tmp/vp-" || name === "/tmp/vt-" ? path.join(${JSON.stringify(parent)}, path.basename(name)) : prefix, options);
};
syncBuiltinESMExports();\n`);
    const manifest = JSON.parse(readFileSync(join(SERVER, "package.json"), "utf8")) as { scripts: { "e2e:temp-leaks": string } };
    // The direct package script exposes the proof's exit code; the pnpm case exercises the terminal job.
    const run = spawn(launcher === "pnpm" ? "pnpm" : "/bin/sh", launcher === "pnpm" ? ["e2e:temp-leaks"] : ["-c", `exec ${manifest.scripts["e2e:temp-leaks"]}`], {
      cwd: SERVER,
      detached: true,
      env: { ...process.env, PATH: `${join(SERVER, "node_modules/.bin")}:${process.env["PATH"] ?? "/usr/bin:/bin"}`, [RUN_LOCK_PATH_ENV]: lockPath, NODE_OPTIONS: `${process.env["NODE_OPTIONS"] ?? ""} --import ${JSON.stringify(preload)}` },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    run.stdout.on("data", (c: Buffer) => (output += c.toString("utf8")));
    run.stderr.on("data", (c: Buffer) => (output += c.toString("utf8")));
    const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => run.once("close", (code, stoppedBy) => { done({ code, signal: stoppedBy }); }));
    try {
      for (let i = 0; i < 400 && !output.includes("waiting for") && run.exitCode === null; i += 1) await new Promise((r) => setTimeout(r, 100));
      if (!output.includes("waiting for")) throw new Error(`the proof never reached the lock wait:\n${output}`);
      expect(readdirSync(parent).sort().map((name) => name.slice(0, 3))).toEqual(["vp-", "vt-"]);
      if (run.pid === undefined) throw new Error("the proof has no process group");
      if (launcher === "pnpm") process.kill(-run.pid, signal);
      else run.kill(signal);
      const stopped = await ended;
      if (launcher === "direct") expect(stopped.code).toBe(signal === "SIGINT" ? 130 : 143);
      else expect(stopped.signal === signal || stopped.code === (signal === "SIGINT" ? 130 : 143)).toBe(true);
      expect(readdirSync(parent)).toEqual([]);
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      if (run.exitCode === null && run.signalCode === null && run.pid !== undefined) process.kill(-run.pid, "SIGKILL");
      lock.release();
    }
  });
});
