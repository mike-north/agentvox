/**
 * Finds and loads the bridge's `.env` file: the OpenAI key and project, and the mailbox's bucket
 * and region, all live in the same file.
 *
 * The file is always read when one is found, even if some of its variables are already set in the
 * shell: Node's `process.loadEnvFile` never overrides a variable that is already set, so the shell
 * wins for the variables it sets and the file fills in the rest. Only the first file found is
 * loaded.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** How many directories above `cwd` are searched for a `.env`. */
const MAX_DEPTH = 6;

/**
 * Where a `.env` is looked for, in order: `cwd` and up to {@link MAX_DEPTH} parents, then
 * `packageRoot`, then the repository root two levels above it.
 */
export function dotEnvCandidates(cwd: string, packageRoot: string): string[] {
  const candidates: string[] = [];
  let dir = cwd;
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    candidates.push(join(dir, ".env"));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  candidates.push(join(packageRoot, ".env"), join(packageRoot, "..", "..", ".env"));
  return candidates;
}

/**
 * Loads the first readable `.env` among {@link dotEnvCandidates} into `process.env` without
 * overriding variables already set. Returns the file it loaded, or null when none was found;
 * never throws (an unreadable file is skipped).
 */
export function loadDotEnv(cwd: string, packageRoot: string): string | null {
  for (const file of dotEnvCandidates(cwd, packageRoot)) {
    if (!existsSync(file)) continue;
    try {
      process.loadEnvFile(file);
      return file;
    } catch {
      // ignore unreadable env files and keep looking
    }
  }
  return null;
}
