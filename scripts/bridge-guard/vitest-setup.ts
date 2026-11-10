/**
 * Vitest `setupFiles` entry that arms the bridge guard in every test worker and fails any test
 * that provoked a violation, even when the code under test swallowed the error. See
 * `net-guard.ts` (network) and `spawn-guard.ts` (spawned bridge clients).
 *
 * Wired into the vitest config of every workspace package, because any test can start a process or
 * open a socket; `scripts/bridge-guard-wiring.test.ts` fails when a config lacks it. The guard's
 * handle is also published on `globalThis` so a package can prove its config is wired without
 * importing from this directory.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach } from "vitest";
import { GUARD_LOG_ENV, drainViolations, installFetchGuard, installNetGuard } from "./net-guard.ts";
import { installSpawnGuard } from "./spawn-guard.ts";

/** Key of the handle on `globalThis`: `{ drain(): string[] }`. */
export const GUARD_HANDLE = Symbol.for("agentvox.bridgeGuard");

if (process.env[GUARD_LOG_ENV] === undefined || process.env[GUARD_LOG_ENV] === "") {
  const dir = mkdtempSync(join(tmpdir(), "vox-guard-"));
  const log = join(dir, "violations.jsonl");
  writeFileSync(log, "");
  process.env[GUARD_LOG_ENV] = log;
  process.on("exit", () => {
    rmSync(dir, { recursive: true, force: true });
  });
}

installNetGuard();
installFetchGuard();
installSpawnGuard();


(globalThis as Record<symbol, unknown>)[GUARD_HANDLE] = { drain: drainViolations };

function failOnViolations(): void {
  const violations = drainViolations();
  if (violations.length > 0) {
    throw new Error(
      `The bridge guard blocked ${String(violations.length)} attempt(s) to reach the default bridge port:\n` +
        violations.map((v) => `  - ${v}`).join("\n"),
    );
  }
}

afterEach(failOnViolations);
afterAll(failOnViolations);
