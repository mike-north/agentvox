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
 * The guard script stays on disk after the file's tests, so a process that outlives them still
 * reaches the guard, not the real `claude`; the run's global teardown removes it (see
 * `claude-guard-global.ts`).
 */
import { accessSync, constants, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll } from "vitest";
import { GUARD_ROOT_ENV } from "./claude-guard-global.js";

/** The directory holding the guard `claude`, first on this test file's `PATH`. */
export const CLAUDE_GUARD_DIR = mkdtempSync(join(process.env[GUARD_ROOT_ENV] ?? tmpdir(), "vox-claude-guard-"));

/** Set to `1` in the environment of a `claude plugin test` run to let that one call through to the real CLI. */
export const ALLOW_PLUGIN_TEST_ENV = "VOX_TEST_ALLOW_CLAUDE_PLUGIN_TEST";

/**
 * `path` with the guard directory first. Use it for every `PATH` a test builds by hand for a
 * subprocess; a `PATH` inherited from `process.env` already has the guard first.
 */
export function guardedPath(path: string): string {
  return `${CLAUDE_GUARD_DIR}${delimiter}${path}`;
}

/** One line per guarded call: its arguments, space-separated. */
const CALL_LOG = join(CLAUDE_GUARD_DIR, "calls.log");

/** The real `claude` on the inherited `PATH`, for the one call that passes through; null when none is installed. */
function realClaude(path: string): string | null {
  for (const dir of path.split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, "claude");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  return null;
}

/** Quotes `value` for a POSIX shell. */
const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

const real = realClaude(process.env["PATH"] ?? "");
const passThrough =
  real === null ? "" : `if [ "\${${ALLOW_PLUGIN_TEST_ENV}:-}" = 1 ] && [ "$1" = plugin ] && [ "$2" = test ]; then exec ${shellQuote(real)} "$@"; fi\n`;
writeFileSync(
  join(CLAUDE_GUARD_DIR, "claude"),
  "#!/bin/sh\n" +
    passThrough +
    `printf '%s\\n' "$*" >> ${shellQuote(CALL_LOG)}\n` +
    `echo "claude is not available to tests: inject a fake (resolveBoundSession, a RunCommand, or a fake claude on PATH)" >&2\n` +
    "exit 127\n",
  { mode: 0o755 },
);
writeFileSync(CALL_LOG, "");
process.env["PATH"] = `${CLAUDE_GUARD_DIR}${delimiter}${process.env["PATH"] ?? ""}`;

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
