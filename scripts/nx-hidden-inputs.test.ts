/**
 * The fingerprint Nx adds to the typecheck and lint task hashes for what git never shows it.
 *
 * Nx hashes only files git tracks or lists as untracked, so a gitignored TypeScript file that a
 * tsconfig still compiles, or a dependency tree installed from an older lockfile, could replay a
 * green typecheck that no longer holds (found by review of the Nx pilot: a `src/*.local.ts` with a
 * type error replayed green). The fingerprint must change with exactly those inputs and stay put
 * for everything Nx already hashes or that tsc never reads.
 *
 * @see https://nx.dev/docs/kb/configure-inputs
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { hiddenInputsFingerprint, ignoredSourceFiles } from "./nx-hidden-inputs.ts";

let root: string;

function write(path: string, content: string): void {
  const full = join(root, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nx-hidden-inputs-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  write(".gitignore", "node_modules/\ndist/\n*.local.*\nscratch/\npublic/main.js\n");
  write("pkg/src/tracked.ts", "export const a = 1;\n");
  write("node_modules/.pnpm/lock.yaml", "lockfileVersion: '9.0'\n");
});

describe("ignoredSourceFiles", () => {
  it("lists gitignored TypeScript, including inside an ignored directory, and nothing tracked", () => {
    write("pkg/src/config.local.ts", "export const b = 2;\n");
    write("pkg/src/scratch/try.ts", "export const c = 3;\n");
    write("pkg/src/scratch/notes.txt", "not source\n");
    expect(ignoredSourceFiles(root, ["pkg"])).toEqual(["pkg/src/config.local.ts", "pkg/src/scratch/try.ts"]);
  });

  it("skips node_modules, dist and ignored JavaScript build output", () => {
    write("pkg/node_modules/x/index.d.ts", "export {};\n");
    write("pkg/dist/index.d.ts", "export {};\n");
    write("pkg/public/main.js", "console.log(1);\n");
    expect(ignoredSourceFiles(root, ["pkg"])).toEqual([]);
  });
});

describe("hiddenInputsFingerprint", () => {
  it("changes when a gitignored TypeScript file is added or edited", () => {
    const before = hiddenInputsFingerprint(root, ["pkg"]);
    write("pkg/src/config.local.ts", 'export const x: number = "s";\n');
    const added = hiddenInputsFingerprint(root, ["pkg"]);
    write("pkg/src/config.local.ts", "export const x = 1;\n");
    const edited = hiddenInputsFingerprint(root, ["pkg"]);
    expect(new Set([before, added, edited]).size).toBe(3);
  });

  it("changes when the installed lockfile differs, as after an install that lags the lockfile", () => {
    const before = hiddenInputsFingerprint(root, ["pkg"]);
    write("node_modules/.pnpm/lock.yaml", "lockfileVersion: '9.0'\npackages: {}\n");
    expect(hiddenInputsFingerprint(root, ["pkg"])).not.toBe(before);
  });

  it("stays the same for a tracked edit, which Nx hashes itself, and for build output", () => {
    const before = hiddenInputsFingerprint(root, ["pkg"]);
    write("pkg/src/tracked.ts", "export const a = 2;\n");
    write("pkg/dist/index.d.ts", "export {};\n");
    write("pkg/public/main.js", "console.log(2);\n");
    expect(hiddenInputsFingerprint(root, ["pkg"])).toBe(before);
  });
});
