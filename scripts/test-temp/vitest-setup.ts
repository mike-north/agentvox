/**
 * Vitest `setupFiles` entry that gives every test file its own temporary directory (see
 * `temp-scope.ts`) and removes it when the file ends, however the tests went. `pnpm test` then
 * leaves nothing in the user's temporary directory, in a worktree or in CI.
 *
 * A file that makes a directory with `mkdtemp` outside the scope's root and does not remove it
 * fails, naming the directory; the directory is removed either way. Anything made under
 * `os.tmpdir()` needs no cleanup from the test: the root is the cleanup.
 *
 * Wired into every vitest config in the workspace, before any setup file that creates temporary
 * directories; `scripts/test-temp-wiring.test.ts` fails when a config lacks it. Its handle is also
 * published on `globalThis` so a package can prove its config is wired without importing from here.
 *
 * Also removes the root when the worker exits or is told to stop (SIGTERM, SIGINT, SIGHUP).
 */
import { afterAll } from "vitest";
import { startTempScope } from "./temp-scope.ts";

/** Key of the handle on `globalThis`: `{ root: string }`. */
export const TEMP_SCOPE_HANDLE = Symbol.for("agentvox.tempScope");

const scope = startTempScope();
(globalThis as Record<symbol, unknown>)[TEMP_SCOPE_HANDLE] = { root: scope.root };

const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

// Backstop for a worker that ends without reaching `afterAll`: only synchronous work runs here.
process.on("exit", () => {
  scope.dispose();
});
for (const signal of STOP_SIGNALS) {
  process.on(signal, () => {
    scope.dispose();
    // A listener cancels the default action. When this is the only one, end the worker the way
    // the signal would have; otherwise another handler (the child reaper) ends it.
    if (process.listenerCount(signal) === 1) {
      for (const name of STOP_SIGNALS) process.removeAllListeners(name);
      process.kill(process.pid, signal);
    }
  });
}

afterAll(() => {
  const leaked = scope.dispose();
  if (leaked.length > 0) {
    throw new Error(
      `This file left temporary directories outside its scoped temp root (${leaked.join(", ")}); they have been removed. ` +
        "Create them under os.tmpdir(), or remove them in the test.",
    );
  }
});
