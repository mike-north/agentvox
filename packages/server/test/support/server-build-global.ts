/**
 * The run-wide bundle of the server's two Node entry points (`cli.js` and `mcp/voice-tools.js`)
 * that the subprocess tests spawn; `server-build.ts` is the per-file side that names its paths.
 *
 * Why a bundle and not the TypeScript sources through tsx: every child started with
 * `--import tsx` runs tsx's loader and resolves and loads the source graph module by module. That
 * costs it about twice the CPU of the bundled entry: about 0.3 to 0.45 s against 0.15 to 0.2 s for
 * `vox doctor` or the MCP server, and 0.6 to 0.8 s against 0.3 s for a bridge to answer. On a
 * machine already loaded by other work, a child's wall time grows with the CPU it needs, so the
 * tsx children are what pushed suites that start several of them per case past their timeouts.
 *
 * The bundle is the shipped build (`scripts/build-server.mjs`, same esbuild options), made from the
 * current sources once when the run starts and again before each watch-mode rerun, so a test never
 * runs a stale `dist/`. It goes into a throwaway directory laid out like an installed package, never
 * into the checkout's `dist/`, which a bridge started from this checkout may still load chunks from:
 *
 *   <root>/dist/            the bundle
 *   <root>/public           -> the package's `public/` (the page the bridge serves)
 *   <root>/package.json     -> the package's manifest (the bridge's source version reads it)
 *   <root>/node_modules     -> the package's dependencies, which the build keeps external
 *
 * The root reaches the workers through {@link SERVER_BUILD_ENV}, as the claude guard's root does,
 * and is removed when the run ends.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The environment variable carrying the bundle's root directory to the workers. */
export const SERVER_BUILD_ENV = "VOX_TEST_SERVER_BUILD";

/**
 * The one part of vitest's `TestProject` this setup uses. Declared here because importing the type
 * from `vitest/node` pulls in declarations this package's strict typecheck cannot read.
 *
 * @see https://vitest.dev/config/#globalsetup
 */
interface RerunningProject {
  onTestsRerun(callback: () => void): void;
}

/** The server package's own directory. */
const PACKAGE_DIR = fileURLToPath(new URL("../..", import.meta.url));

/** Bundles the entry points into `<root>/dist` with the shipped build script; throws with its output if it fails. */
function bundle(root: string): void {
  const built = spawnSync(process.execPath, [join(PACKAGE_DIR, "scripts", "build-server.mjs"), "--outdir", join(root, "dist")], {
    encoding: "utf8",
  });
  if (built.status !== 0) {
    throw new Error(`Could not bundle the server for the subprocess tests (status ${String(built.status)}):\n${built.stdout}${built.stderr}`);
  }
}

export default function setup(project: RerunningProject): () => void {
  const root = mkdtempSync(join(tmpdir(), "vox-test-build-"));
  for (const name of ["public", "package.json", "node_modules"]) symlinkSync(join(PACKAGE_DIR, name), join(root, name));
  bundle(root);
  process.env[SERVER_BUILD_ENV] = root;
  // Watch mode reruns tests after a source change; rebuild first, so they spawn the changed code.
  project.onTestsRerun(() => {
    bundle(root);
  });
  return () => {
    rmSync(root, { recursive: true, force: true });
  };
}
