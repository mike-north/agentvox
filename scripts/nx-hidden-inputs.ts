/**
 * The inputs Nx cannot see, printed as one fingerprint for an Nx `runtime` input (nx.json).
 *
 * Nx hashes a project's files through git, so a file that `.gitignore` matches never reaches a task
 * hash, even when tsc or ESLint reads it. Two kinds of such file can change a typecheck or lint
 * result:
 *   - TypeScript source that an ignore pattern happens to match (`*.local.ts`, a nested
 *     `scratch/` or `coverage/` directory), which a tsconfig's `src/**` include still compiles;
 *   - the installed dependency tree, which can lag the lockfile Nx does hash (a lockfile pulled
 *     before `pnpm install`). pnpm records what it installed in `node_modules/.pnpm/lock.yaml`.
 * Without this fingerprint, a result checked against either would replay after it changed.
 *
 * It is not responsible for anything git already tracks or lists as untracked: Nx hashes those
 * itself. `node_modules` and `dist` directories are skipped, the first because the installed
 * lockfile stands for it and the second because `dist` is build output, hashed through the task
 * that writes it.
 *
 * Run it with Node's native type stripping: `node scripts/nx-hidden-inputs.ts <dir>...`, from the
 * repository root. It prints one line, a SHA-256 over the paths and contents it found, so the
 * output stays short however many files it covers.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * TypeScript, which tsc and typed ESLint both read. Ignored JavaScript is left out: the only such
 * files today are build output (`public/main.js`), which ESLint ignores and which would otherwise
 * turn every rebuild into a cache miss.
 */
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

/** Directories never walked: covered by the installed lockfile, or by the task that writes them. */
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", ".nx", ".stage"]);

const isSource = (path: string): boolean => SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext));

/** Every file under `dir`, skipping the directories above. */
function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) files.push(...walk(path));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

/**
 * The gitignored source files under `dirs`, relative to `root`, sorted. Git collapses an ignored
 * directory into one entry, so such a directory is walked for its files.
 */
export function ignoredSourceFiles(root: string, dirs: readonly string[]): string[] {
  const listed = execFileSync(
    "git",
    ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", "--", ...dirs],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter((entry) => entry !== "");
  const files: string[] = [];
  for (const entry of listed) {
    if (entry.endsWith("/")) {
      const name = entry.slice(0, -1).split("/").pop() ?? "";
      if (!SKIPPED_DIRECTORIES.has(name)) files.push(...walk(join(root, entry)).map((f) => f.slice(root.length + 1)));
    } else {
      files.push(entry);
    }
  }
  return files.filter(isSource).sort();
}

/** The fingerprint of the hidden inputs under `dirs`: ignored sources and the installed lockfile. */
export function hiddenInputsFingerprint(root: string, dirs: readonly string[]): string {
  const hash = createHash("sha256");
  const installed = join(root, "node_modules", ".pnpm", "lock.yaml");
  hash.update(existsSync(installed) ? readFileSync(installed) : "no installed lockfile");
  for (const file of ignoredSourceFiles(root, dirs)) {
    const path = join(root, file);
    hash.update(`\0${file}\0`);
    if (statSync(path).isFile()) hash.update(readFileSync(path));
  }
  return hash.digest("hex");
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  console.log(hiddenInputsFingerprint(process.cwd(), process.argv.slice(2)));
}
