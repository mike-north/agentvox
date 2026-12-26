/**
 * Pins how the subprocess tests start the server's entry points and how their shared build script
 * treats custom output directories. Test entry points come from the run's bundle
 * (`server-build-global.ts`), never from the TypeScript sources through tsx; custom build output
 * is replaceable only after the build has claimed it.
 *
 * Regression: the CLI subprocess suites (doctor-lenient, doctor-parity, voice-tools, say-notices,
 * vox) timed out whenever other work loaded the machine, and passed alone. Each child they started
 * with `--import tsx` needed about twice the CPU of the bundled entry, and on a loaded machine a
 * child's wall time grows with the CPU it needs, so cases that start two to six children overran
 * their budget. Whether a given run times out depends on the load, so no test can fail on the old
 * code deterministically; the first case here fails on it instead, by naming the cause.
 */
import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { CLI_BUNDLE, MCP_BUNDLE } from "./server-build.js";

const run = promisify(execFile);
const PACKAGE_DIR = fileURLToPath(new URL("../..", import.meta.url));
const BUILD_SCRIPT = join(PACKAGE_DIR, "scripts", "build-server.mjs");
const TEST_DIR = join(PACKAGE_DIR, "test");

/** Every TypeScript file under `test/`. */
function testSources(dir: string = TEST_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return testSources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

/**
 * A quoted path naming an entry point's TypeScript source: what a test spawns it from, as in
 * `new URL("../../src/cli.ts", …)`, `join(root, "src", "cli.ts")` or
 * `["--import", "tsx", join(ROOT, "src/mcp/voice-tools.ts")]`. An import of a module from those
 * files (`from "../../src/mcp/voice-tools.js"`) runs in the test's own process and is not one.
 */
const ENTRY_SOURCE_LITERAL = /["'][^"'\n]*\b(?:cli|voice-tools)\.ts["']/;

describe("the subprocess tests' entry points", () => {
  it("are never spawned from their TypeScript sources", () => {
    const offenders = testSources()
      .filter((file) => file !== fileURLToPath(import.meta.url))
      .flatMap((file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .map((line, index) => ({ line, at: `${relative(PACKAGE_DIR, file)}:${String(index + 1)}` }))
          .filter(({ line }) => ENTRY_SOURCE_LITERAL.test(line))
          .map(({ at, line }) => `${at}: ${line.trim()}`),
      );
    expect(offenders).toEqual([]);
  });

  it("recognises the forms the suites used to spawn the sources with", () => {
    for (const line of [
      'const CLI_ENTRY = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));',
      'symlinkSync(join(SERVER_ROOT, "src", "cli.ts"), join(pkg, "dist", "cli.js"));',
      'join(SERVER_ROOT, "src", "mcp", "voice-tools.ts"),',
      'args: ["--import", "tsx", join(ROOT, "src/mcp/voice-tools.ts")], cwd: ROOT,',
    ]) {
      expect(ENTRY_SOURCE_LITERAL.test(line), line).toBe(true);
    }
    expect(ENTRY_SOURCE_LITERAL.test('import { callBridge } from "../../src/mcp/voice-tools.js";')).toBe(false);
  });

  it("are the bundle, run by plain node, reporting this package's version", async () => {
    const { version } = JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8")) as { version: string };
    const { stdout } = await run(process.execPath, [CLI_BUNDLE, "--version"], {
      // `--version` makes no request; a port of its own all the same, as every bridge client here has.
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", VOX_PORT: "1" },
    });
    expect(stdout.trim()).toBe(version);
    expect(CLI_BUNDLE.endsWith(`${sep}dist${sep}cli.js`)).toBe(true);
    expect(MCP_BUNDLE.endsWith(`${sep}dist${sep}mcp${sep}voice-tools.js`)).toBe(true);
  });

  it("sit outside the checkout, beside the package's own page and manifest", () => {
    const root = join(CLI_BUNDLE, "..", "..");
    // Never the checkout's dist/, which a bridge started from this checkout may still load chunks from.
    expect(realpathSync(CLI_BUNDLE).startsWith(PACKAGE_DIR)).toBe(false);
    // The bridge serves the page from its package root's public/ and reads the manifest there.
    expect(realpathSync(join(root, "public"))).toBe(realpathSync(join(PACKAGE_DIR, "public")));
    expect(realpathSync(join(root, "package.json"))).toBe(realpathSync(join(PACKAGE_DIR, "package.json")));
  });
});

describe("the server build's custom output directory", () => {
  it("refuses to erase a populated directory the build does not own", async () => {
    const outdir = join(tmpdir(), "populated-custom-server-build");
    const sentinel = join(outdir, "source.txt");
    const original = "source content must survive a refused build\n";
    mkdirSync(outdir);
    writeFileSync(sentinel, original);

    await expect(run(process.execPath, [BUILD_SCRIPT, "--outdir", outdir])).rejects.toMatchObject({ code: 1 });
    expect(readFileSync(sentinel, "utf8")).toBe(original);
  });

  it("builds into an empty custom directory and rebuilds its own output", async () => {
    const outdir = join(tmpdir(), "empty-custom-server-build");
    mkdirSync(outdir);

    await run(process.execPath, [BUILD_SCRIPT, "--outdir", outdir]);
    await run(process.execPath, [BUILD_SCRIPT, "--outdir", outdir]);

    expect(readdirSync(outdir)).toContain("cli.js");
    expect(readdirSync(join(outdir, "mcp"))).toContain("voice-tools.js");
  });
});
