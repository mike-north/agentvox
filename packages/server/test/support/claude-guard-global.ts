/**
 * The claude guard's fixed home and the run-wide setup around it (`no-real-claude.ts` is the
 * per-file side).
 *
 * The guard `claude` lives at one fixed path, {@link CLAUDE_GUARD_DIR}, and is never deleted: a
 * process that outlives a test file, or the whole run, still meets the guard rather than the real
 * `claude`. Its content is identical in every run, and it is written to a temporary file and
 * renamed into place, so concurrent runs (other worktrees) can rewrite it safely. Per-file call
 * logs are not shared: each run keeps them in its own root, removed when the run ends.
 *
 * The root is removed by the teardown when the run ends normally. An interrupted run (SIGINT or
 * SIGTERM to the runner) skips the teardown, so the setup also removes the root from its own signal
 * and exit handlers, synchronously. The guard stays where it is, so processes that outlive the run
 * still meet it. A SIGKILL of the runner is the one ending nothing here can observe.
 *
 * After the run, the teardown checks the one straggler the guard's own tests start on purpose,
 * removes the root, and then starts a process the way a late straggler would, to confirm it still
 * meets the guard.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/** The fixed directory holding the guard `claude`; the same in every run. */
// Built from the real temp directory: inside a test file `os.tmpdir()` is that file's scoped root.
export const CLAUDE_GUARD_DIR = join(process.env["VOX_TEST_REAL_TMPDIR"] ?? tmpdir(), "vox-claude-guard");

/** Set to `1` in the environment of a `claude plugin test` run to let that one call through to the real CLI. */
export const ALLOW_PLUGIN_TEST_ENV = "VOX_TEST_ALLOW_CLAUDE_PLUGIN_TEST";

/**
 * Prefix of the per-file `PATH` entry that tells the guard where to record a refused call: the guard
 * appends to `calls` inside the first `PATH` directory whose name starts with it. `PATH` is the
 * channel because it is the one thing every child keeps, including the bridge's commands, whose
 * environment is scrubbed. With no such entry, or once the directory is gone, a call is refused
 * unrecorded.
 */
export const CALL_LOG_DIR_PREFIX = "vox-call-log-";

/** Names the real `claude` the one allowed call passes through to. */
export const REAL_CLAUDE_ENV = "VOX_TEST_REAL_CLAUDE";

/** The guard script. Static, so every run writes the same bytes and a concurrent rewrite is harmless. */
const GUARD_SCRIPT = `#!/bin/sh
if [ "\${${ALLOW_PLUGIN_TEST_ENV}:-}" = 1 ] && [ "$1" = plugin ] && [ "$2" = test ] && [ -n "\${${REAL_CLAUDE_ENV}:-}" ]; then exec "$${REAL_CLAUDE_ENV}" "$@"; fi
log=
oldifs=$IFS; IFS=:
for dir in $PATH; do case "\${dir##*/}" in ${CALL_LOG_DIR_PREFIX}*) log=$dir/calls; break;; esac; done
IFS=$oldifs
if [ -n "$log" ]; then printf '%s\\n' "$*" >> "$log" 2>/dev/null; fi
echo "claude is not available to tests: inject a fake (resolveBoundSession, a RunCommand, or a fake claude on PATH)" >&2
exit 127
`;

/**
 * Writes the guard script at {@link CLAUDE_GUARD_DIR}. Safe to call from any number of processes and
 * runs at once: it writes a uniquely named temporary file and renames it over the target.
 */
export function ensureGuardScript(): void {
  mkdirSync(CLAUDE_GUARD_DIR, { recursive: true });
  const temporary = join(CLAUDE_GUARD_DIR, `.claude.${String(process.pid)}.${String(Date.now())}.${Math.random().toString(36).slice(2)}`);
  writeFileSync(temporary, GUARD_SCRIPT, { mode: 0o755 });
  renameSync(temporary, join(CLAUDE_GUARD_DIR, "claude"));
}

/** The real `claude` on `path` (skipping the guard); null when none is installed. */
export function findRealClaude(path: string): string | null {
  for (const dir of path.split(delimiter)) {
    if (dir === "" || dir === CLAUDE_GUARD_DIR) continue;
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

/** The environment variable carrying the shared parent of every file's guard directory to the workers. */
export const GUARD_ROOT_ENV = "VOX_TEST_CLAUDE_GUARD_ROOT";

/** Files the straggler test and this teardown agree on, inside the shared parent. */
export const STRAGGLER_FILES = { started: "straggler.started", result: "straggler.result", stderr: "straggler.stderr" } as const;

/** How long the teardown waits for the straggler to finish. */
const STRAGGLER_WAIT_MS = 15_000;

export default function setup(): () => Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "vox-claude-guards-"));
  process.env[GUARD_ROOT_ENV] = root;
  // The teardown below removes this root, so test files need not remove what they put in it.
  process.env["VOX_TEST_REAPED_ROOT"] = root;
  const original = process.env["PATH"] ?? "";
  const real = findRealClaude(original);
  if (real !== null) process.env[REAL_CLAUDE_ENV] = real;
  ensureGuardScript();
  process.env["PATH"] = `${CLAUDE_GUARD_DIR}${delimiter}${original}`;
  // Backstop for the ways the runner ends without reaching the teardown: only synchronous work runs here.
  const removeRoot = (): void => {
    rmSync(root, { recursive: true, force: true });
  };
  // Prepended: the runner's own handlers end the process with `process.exit()` from inside theirs,
  // which skips every listener queued behind them, so these must run first. They only remove the root.
  process.prependOnceListener("exit", removeRoot);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.prependOnceListener(signal, removeRoot);
  return async () => {
    try {
      if (existsSync(join(root, STRAGGLER_FILES.started))) {
        const deadline = Date.now() + STRAGGLER_WAIT_MS;
        while (!existsSync(join(root, STRAGGLER_FILES.result)) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!existsSync(join(root, STRAGGLER_FILES.result))) {
          throw new Error("The claude guard's straggler never finished, so its check could not run.");
        }
        const stderr = existsSync(join(root, STRAGGLER_FILES.stderr)) ? readFileSync(join(root, STRAGGLER_FILES.stderr), "utf8") : "";
        if (!stderr.includes("claude is not available to tests")) {
          throw new Error(
            `A process that outlived its test file reached something other than the claude guard (stderr: ${JSON.stringify(stderr)}).`,
          );
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    // A process started after the run, with the environment tests hand out, must still meet the guard.
    const late = spawnSync("/bin/sh", ["-c", "claude agents --json"], { encoding: "utf8", env: process.env });
    if (late.status !== 127 || !late.stderr.includes("claude is not available to tests")) {
      throw new Error(`A process started after teardown did not meet the claude guard (status ${String(late.status)}, stderr: ${JSON.stringify(late.stderr)}).`);
    }
  };
}
