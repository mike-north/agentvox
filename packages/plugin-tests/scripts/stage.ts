/**
 * Builds the tree the plugin's tests run in: a copy of the plugin exactly as users install it, with
 * this package's `tests/` laid over it at the same relative paths.
 *
 * Why a copy: `claude plugin test <dir>` loads the hooks module from `<dir>/hooks/hooks.json` and
 * refuses a module outside `<dir>` (path traversal, symlinks included), and every test and fixture
 * names the plugin's sources relatively (`./surface`, `../types`). The installed directory must not
 * carry tests, so the combined tree exists only here, under the gitignored `.stage/`.
 *
 * Responsible for: producing `.stage/agentvox` and failing when a test file would overwrite a plugin
 * file. Not responsible for running anything.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The plugin as users install it: the only directory the marketplace entry points at. */
export const PLUGIN_SOURCE = resolve(packageRoot, "..", "..", "agent-plugins", "agentvox");

/** Where the combined tree is written; `claude plugin test` and vitest run with this as their root. */
export const STAGED_PLUGIN = join(packageRoot, ".stage", "agentvox");

const TESTS = join(packageRoot, "tests");

/** Directories that hold dependencies or engine-written declarations, never the plugin's own files. */
const SKIPPED = (src: string): boolean => !/(^|\/)(node_modules|\.claude-plugin\/types)(\/|$)/.test(src);

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else yield path;
  }
}

/** Recreates the staged tree and returns its root. Safe to call repeatedly. */
export function stagePlugin(): string {
  rmSync(STAGED_PLUGIN, { recursive: true, force: true });
  mkdirSync(STAGED_PLUGIN, { recursive: true });
  cpSync(PLUGIN_SOURCE, STAGED_PLUGIN, { recursive: true, filter: SKIPPED });
  for (const file of files(TESTS)) {
    const target = join(STAGED_PLUGIN, relative(TESTS, file));
    if (existsSync(target)) {
      throw new Error(`tests/${relative(TESTS, file)} would overwrite the plugin's own ${relative(PLUGIN_SOURCE, target)}`);
    }
    mkdirSync(dirname(target), { recursive: true });
    cpSync(file, target);
  }
  // The scratch-session probe is tested against the host here without entering the installed plugin.
  const probe = join(STAGED_PLUGIN, "hooks/settled-probe.ts");
  if (existsSync(probe)) throw new Error("the staged probe would overwrite a plugin file");
  copyFileSync(resolve(packageRoot, "../server/e2e/harness/settled-probe.ts"), probe);
  return STAGED_PLUGIN;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(stagePlugin());
}
