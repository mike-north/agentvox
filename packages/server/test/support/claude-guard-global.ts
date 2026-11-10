/**
 * Vitest global setup for the claude guard (`no-real-claude.ts`): gives every test file's guard
 * directory one shared parent, and removes that parent once the whole run has ended.
 *
 * Why not remove each guard when its file ends: a subprocess that outlives its file's tests must
 * still find the guard, not the real `claude`. Only when every file is done can nothing a test
 * started still need the script. Before removing, the teardown checks the one straggler the guard's
 * own tests start on purpose (a process that calls `claude` after its file ended) and fails the run
 * if it reached anything but the guard.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The environment variable carrying the shared parent of every file's guard directory to the workers. */
export const GUARD_ROOT_ENV = "VOX_TEST_CLAUDE_GUARD_ROOT";

/** Files the straggler test and this teardown agree on, inside the shared parent. */
export const STRAGGLER_FILES = { started: "straggler.started", result: "straggler.result", stderr: "straggler.stderr" } as const;

/** How long the teardown waits for the straggler to finish. */
const STRAGGLER_WAIT_MS = 15_000;

export default function setup(): () => Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "vox-claude-guards-"));
  process.env[GUARD_ROOT_ENV] = root;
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
  };
}
