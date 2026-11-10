/**
 * Keeps the real `claude` CLI out of the server's tests. Loaded before every test file (vitest
 * `setupFiles`), it puts a guard `claude` first on `PATH`, which every in-process command and
 * every subprocess built from `process.env.PATH` inherits. The guard runs nothing: it records the
 * call, says why on stderr and exits 127. After the file's tests, any recorded call fails the file.
 *
 * Why: the real `claude agents --json` reads and writes the user's Claude state under `HOME`, and
 * a test that reaches it depends on whatever sessions happen to run on the machine. A test that
 * needs session discovery injects a fake instead: `resolveBoundSession` or a `RunCommand` in
 * process, or its own fake `claude` ahead of this guard on a subprocess's `PATH`.
 *
 * One call passes through, and only for a caller that opts in with {@link ALLOW_PLUGIN_TEST_ENV}:
 * `claude plugin test <fixture>`, which `say-notices.test.ts` runs on purpose to check the vox
 * plugin against Claude Code's real hooks engine. It runs a fixture plugin's tests, not a session
 * lookup.
 *
 * A subprocess that builds its own `PATH` must put the guard first with {@link guardedPath}:
 * where Claude Code is installed beside `node` (as CI does), a path of `dirname(node):/usr/bin`
 * would otherwise find the real `claude`.
 *
 * The guard script has a fixed home and is never deleted, so a process that outlives the file's
 * tests, or the run, still reaches the guard, not the real `claude` (see `claude-guard-global.ts`).
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll } from "vitest";
import {
  ALLOW_PLUGIN_TEST_ENV,
  CALL_LOG_DIR_PREFIX,
  CLAUDE_GUARD_DIR,
  ensureGuardScript,
  findRealClaude,
  GUARD_ROOT_ENV,
  REAL_CLAUDE_ENV,
} from "./claude-guard-global.js";

export { ALLOW_PLUGIN_TEST_ENV, CLAUDE_GUARD_DIR };

/**
 * `path` with the guard directory first. Use it for every `PATH` a test builds by hand for a
 * subprocess; a `PATH` inherited from `process.env` already has the guard first.
 */
export function guardedPath(path: string): string {
  return `${CALL_LOG_DIR}${delimiter}${CLAUDE_GUARD_DIR}${delimiter}${path}`;
}

/** This test file's call-log directory, in the run's root; named so the guard finds it on `PATH`. */
const CALL_LOG_DIR = mkdtempSync(join(process.env[GUARD_ROOT_ENV] ?? tmpdir(), CALL_LOG_DIR_PREFIX));

/** One line per guarded call from this test file's processes: its arguments, space-separated. */
const CALL_LOG = join(CALL_LOG_DIR, "calls");

// Idempotent: the global setup has normally written it already.
ensureGuardScript();
const originalPath = process.env["PATH"] ?? "";
const real = process.env[REAL_CLAUDE_ENV] ?? findRealClaude(originalPath);
if (real !== null) process.env[REAL_CLAUDE_ENV] = real;
writeFileSync(CALL_LOG, "");
// The global setup already put the guard on PATH; this file adds its own call-log entry in front.
process.env["PATH"] = `${CALL_LOG_DIR}${delimiter}${
  originalPath.startsWith(`${CLAUDE_GUARD_DIR}${delimiter}`) ? originalPath : `${CLAUDE_GUARD_DIR}${delimiter}${originalPath}`
}`;

/** The guarded calls recorded since the last take, which are then forgotten. */
export function takeClaudeCalls(): string[] {
  const calls = readFileSync(CALL_LOG, "utf8").split("\n").filter((line) => line !== "");
  writeFileSync(CALL_LOG, "");
  return calls;
}

/** Throws, naming each call, when a test has run `claude` since the last take. */
export function assertNoClaudeCalls(): void {
  const calls = takeClaudeCalls();
  if (calls.length === 0) return;
  throw new Error(
    `A test ran the claude CLI (${calls.map((c) => `claude ${c}`).join("; ")}). Tests must never run the real claude: ` +
      "inject resolveBoundSession or a RunCommand, or put a fake claude first on the subprocess's PATH.",
  );
}

afterAll(() => {
  assertNoClaudeCalls();
});
