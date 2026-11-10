/**
 * Scratch directories for the call loop's harness tests, removed when the test file finishes, so
 * `pnpm test` leaves no `agentvox-e2e-*` directory behind in the temporary directory.
 *
 * A test file calls {@link scratchDir} for each directory and `afterAll(removeScratchDirs)` once.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: string[] = [];

/** A new directory under the temporary directory, named `<prefix><random>`, removed by {@link removeScratchDirs}. */
export function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/** Removes every directory {@link scratchDir} made in this test file. */
export function removeScratchDirs(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
}
