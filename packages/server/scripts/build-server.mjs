// Builds the server's two Node entry points into `dist/`: `dist/cli.js` (the bridge CLI that
// `vox start`, `vox probe` and `vox --version` run) and `dist/mcp/voice-tools.js` (the stdio MCP
// server `vox mcp` runs).
//
// The workspace's internal packages (`@agtvox/*`, private and never published) are bundled in, so
// the published `agentvox` runs with only the dependencies its package.json declares. Those
// declared dependencies, and their subpaths, stay external: they are installed next to the
// package as usual.
//
// Code splitting keeps every dynamic `import()` in `cli.ts` (the bridge, the session code, the
// inbox, the S3 store, and the AWS and OpenAI SDKs behind them) in a chunk of its own under
// `dist/chunks/`, so `--help` and `--version` load none of them. Without it esbuild would inline
// them into `cli.js`.
//
// The release identity belongs to the compiled code, not a manifest that a checkout update may
// replace later. Both entry points and every split chunk share this package.json-derived stamp.
//
// Source maps carry no `sourcesContent`, as tsc's maps never did: the package ships no `src/`,
// and the maps' only job is line numbers in stack traces.
//
// `--outdir <dir>` writes the same build somewhere other than `dist/`. Custom destinations must be
// absent, empty or marked as output from this script, so cleanup cannot erase unrelated files. The
// test run uses this option to bundle the entry points it spawns once per run, from the current
// sources, without replacing a `dist/` that a running bridge may still load chunks from.
//
// Usage: node scripts/build-server.mjs [--outdir <dir>]   (typechecking stays in `pnpm check`)
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: { outdir: { type: "string" } } });
const defaultOutdir = join(root, "dist");
const outdir = values.outdir === undefined ? defaultOutdir : resolve(values.outdir);
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (typeof pkg.version !== "string" || pkg.version.length === 0) throw new Error("agentvox package.json needs a version");
const external = Object.keys(pkg.dependencies ?? {}).flatMap((name) => [name, `${name}/*`]);
const entries = { cli: "src/cli.ts", "mcp/voice-tools": "src/mcp/voice-tools.ts" };

/** Identifies a custom directory whose contents this script may replace on a later build. */
const CUSTOM_OUTDIR_MARKER = ".agentvox-server-build";
/** Exact marker contents distinguish build ownership from an unrelated file with the same name. */
const CUSTOM_OUTDIR_MARKER_CONTENT = "agentvox server build output\n";

/** Refuses cleanup when a custom destination contains files this build did not create. */
function assertCustomOutdirReplaceable(dir) {
  let contents;
  try {
    contents = readdirSync(dir);
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  if (contents.length === 0) return;
  const marker = join(dir, CUSTOM_OUTDIR_MARKER);
  if (contents.includes(CUSTOM_OUTDIR_MARKER) && lstatSync(marker).isFile() && readFileSync(marker, "utf8") === CUSTOM_OUTDIR_MARKER_CONTENT) return;
  throw new Error(`Refusing to replace populated custom output directory: ${dir}`);
}

const customOutdir = outdir !== defaultOutdir;
if (customOutdir) assertCustomOutdirReplaceable(outdir);

// Start from owned output only, so no artifact from an earlier build is packed.
rmSync(outdir, { recursive: true, force: true });
if (customOutdir) {
  mkdirSync(outdir, { recursive: true });
  writeFileSync(join(outdir, CUSTOM_OUTDIR_MARKER), CUSTOM_OUTDIR_MARKER_CONTENT, { flag: "wx" });
}

await build({
  absWorkingDir: root,
  entryPoints: Object.values(entries),
  platform: "node",
  define: { __AGENTVOX_BUILD_VERSION__: JSON.stringify(pkg.version) },
  format: "esm",
  target: "node24",
  bundle: true,
  splitting: true,
  sourcemap: true,
  sourcesContent: false,
  outdir,
  outbase: "src",
  chunkNames: "chunks/[name]-[hash]",
  external,
  logLevel: "warning",
});

for (const name of Object.keys(entries)) chmodSync(join(outdir, `${name}.js`), 0o755);
