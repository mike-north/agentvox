/**
 * `pnpm e2e:temp-leaks [scenario...]`: proves a call-loop run leaves no temporary directory behind.
 *
 * Runs `pnpm e2e:call` (Tier A, `what-branch-mcp` unless scenarios are named) with a run-root
 * parent and a `TMPDIR` that are fresh, empty directories made for the proof, then lists what
 * either holds afterwards. Counting a directory nobody else writes to is what makes the answer
 * exact on a machine where other sessions use `/tmp` and `$TMPDIR` too. The run itself takes the
 * machine-wide run lock, so the proof waits for any other run like any other caller.
 *
 * Passes when both directories are empty. Not part of `pnpm test`: it drives a real Claude Code
 * session, Chrome and the voice stand-in, like the loop itself.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RUN_ROOT_PARENT, RUN_ROOT_PARENT_ENV } from "./harness/run-root.js";

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * What `dir` holds, by name, except tsx's own cache directory (`tsx-<uid>`), which the program
 * runner keeps in `TMPDIR` for every TypeScript program and shares between runs.
 */
function entries(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => !/^tsx-\d+$/.test(name))
    .sort();
}

const scenarios = process.argv.slice(2);
// Short, so the bridge's socket path under the run root still fits in 104 bytes.
const parent = mkdtempSync(join(RUN_ROOT_PARENT, "vp-"));
const tmp = mkdtempSync(join(RUN_ROOT_PARENT, "vt-"));
let code = 2;
try {
  const run = spawnSync(process.execPath, [join(HERE, "../node_modules/tsx/dist/cli.mjs"), join(HERE, "run.ts"), ...(scenarios.length > 0 ? scenarios : ["what-branch-mcp"])], {
    stdio: "inherit",
    env: { ...process.env, TMPDIR: tmp, [RUN_ROOT_PARENT_ENV]: parent },
  });
  const left = [...entries(parent).map((n) => `${parent}/${n}`), ...entries(tmp).map((n) => `${tmp}/${n}`)];
  process.stdout.write(`\nrun exited ${String(run.status)}; temp entries left by the run: ${left.length === 0 ? "none" : left.join(", ")}\n`);
  code = run.status === 0 && left.length === 0 ? 0 : 1;
} finally {
  rmSync(parent, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
