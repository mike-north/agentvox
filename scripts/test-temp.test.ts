/**
 * Tests for the per-file temp scope (`test-temp/`): everything a test file makes under the OS temp
 * directory is removed when the file ends, and a file that leaves a directory the scope cannot
 * reap fails instead of leaking it into the user's temp directory.
 *
 * @see https://man7.org/linux/man-pages/man7/unix.7.html (sun_path: 108 bytes on Linux)
 * @see https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/un.h (sun_path: 104 bytes on macOS)
 *
 * Scenarios that must end in a failed file run in a separate vitest process
 * (`test-temp-fixtures/`), with `TMPDIR` pointed at a directory this file owns, so the real temp
 * directory is never touched.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SCOPE_BASE_ENV, removeTree, scopeBase } from "./test-temp/temp-scope.ts";
import { TEMP_SCOPE_HANDLE } from "./test-temp/vitest-setup.ts";

const ROOT = join(import.meta.dirname, "..");

interface FixtureRun {
  readonly status: number | null;
  readonly output: string;
  /** What the fixture's TMPDIR holds after the run. */
  readonly remaining: string[];
  /** The directory the fixture reported making, if it did. */
  readonly made: string | undefined;
  readonly outsideParent: string;
}

/** Runs one fixture file under the temp-scope setup, in a TMPDIR of its own. */
function runFixture(name: string): FixtureRun {
  const home = mkdtempSync(join(tmpdir(), "fixture-run-"));
  const fixtureTmp = join(home, "tmp");
  const outsideParent = join(home, "outside");
  mkdirSync(fixtureTmp);
  mkdirSync(outsideParent);
  const report = join(home, "report");
  const out = spawnSync(
    process.execPath,
    [join(ROOT, "node_modules", "vitest", "vitest.mjs"), "run", "--config", join(import.meta.dirname, "test-temp-fixtures", "vitest.config.ts"), name],
    {
      env: { ...process.env, TMPDIR: fixtureTmp, [SCOPE_BASE_ENV]: fixtureTmp, VOX_TEST_REAL_TMPDIR: fixtureTmp, FIXTURE_REPORT: report, FIXTURE_OUTSIDE_PARENT: outsideParent },
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  return {
    status: out.status,
    output: out.stdout + out.stderr,
    remaining: readdirSync(fixtureTmp),
    made: existsSync(report) ? readFileSync(report, "utf8") : undefined,
    outsideParent,
  };
}

describe("a test file's temp scope", () => {
  it("points os.tmpdir() at a root of its own, which already exists", () => {
    const handle = (globalThis as Record<symbol, { root?: string } | undefined>)[TEMP_SCOPE_HANDLE];
    expect(handle?.root).toBeDefined();
    expect(tmpdir()).toBe(handle?.root);
    expect(existsSync(tmpdir())).toBe(true);
  });

  it("removes a directory left under os.tmpdir() when the file ends, and the file passes", () => {
    const run = runFixture("leaves-inside.fixture.ts");
    expect(run.status).toBe(0);
    expect(run.made).toContain("fixture-inside-");
    expect(existsSync(run.made ?? "")).toBe(false);
    expect(run.remaining).toEqual([]);
  });

  it("removes the scope root when mkdtemp returns Buffers, and the file passes", () => {
    const run = runFixture("buffer-paths.fixture.ts");
    expect(run.status, run.output).toBe(0);
    expect(run.remaining).toEqual([]);
  });

  // Negative: a directory outside the root is not reaped by it, so leaving one is a failure.
  it("fails a file that leaves a directory outside its root, and removes that directory", () => {
    const run = runFixture("leaves-outside.fixture.ts");
    expect(run.status).not.toBe(0);
    expect(run.output).toMatch(/left temporary directories outside its scoped temp root/);
    expect(run.output).toContain(run.made ?? "<no directory reported>");
    expect(existsSync(run.made ?? "")).toBe(false);
    expect(run.remaining).toEqual([]);
  });

  it("passes a file that removes its own directory outside the root", () => {
    const run = runFixture("removes-outside.fixture.ts");
    expect(run.status).toBe(0);
    expect(readdirSync(run.outsideParent)).toEqual([]);
  });
});

/**
 * `sun_path` sizes, including the terminating NUL, written from the man page and `sys/un.h` rather
 * than read from the product's table: a wrong entry there must not excuse itself here.
 */
const SUN_PATH_BYTES: Readonly<Record<string, number>> = { darwin: 104, linux: 108 };

/**
 * The most a test's home directory adds below the scope root, with room to spare (today's longest
 * is `/vox-settings-XXXXXX/home`, 25 bytes).
 */
const TEST_HOME_SUFFIX_BYTES = 60;

/** `/.agentvox/run/65535.sock`: what the bridge adds below a home, for the largest TCP port. */
const BRIDGE_SOCKET_SUFFIX = "/.agentvox/run/65535.sock";

// Regression: since per-file temp roots moved inside macOS's ~49-byte $TMPDIR, a test home's
// private socket path passed 104 bytes and 22 tests failed with "the socket path in your home
// folder is too long". Linux's /tmp hid it.
describe("the socket paths a test home can produce", () => {
  const limit = SUN_PATH_BYTES[platform()];

  it.skipIf(limit === undefined)("stay within the platform's sun_path size", () => {
    const longest = Buffer.byteLength(tmpdir()) + TEST_HOME_SUFFIX_BYTES + Buffer.byteLength(BRIDGE_SOCKET_SUFFIX) + 1;
    expect(longest).toBeLessThanOrEqual(limit ?? 0);
  });

  it("make scope roots in the override when one is named, so scope tests can inspect them", () => {
    const saved = process.env[SCOPE_BASE_ENV];
    process.env[SCOPE_BASE_ENV] = "/somewhere/else";
    try {
      expect(scopeBase()).toBe("/somewhere/else");
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, SCOPE_BASE_ENV);
      else process.env[SCOPE_BASE_ENV] = saved;
    }
  });
});

describe("removeTree", () => {
  it("removes a directory whose permissions a test stripped", () => {
    const dir = mkdtempSync(join(tmpdir(), "stripped-"));
    mkdirSync(join(dir, "inner"));
    writeFileSync(join(dir, "inner", "file"), "x");
    chmodSync(join(dir, "inner"), 0o000);
    chmodSync(dir, 0o500);
    removeTree(dir);
    expect(existsSync(dir)).toBe(false);
  });

  it("does not follow a symlink out of the tree", () => {
    const dir = mkdtempSync(join(tmpdir(), "linked-"));
    const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
    writeFileSync(join(elsewhere, "keep"), "x");
    mkdirSync(join(dir, "sub"));
    symlinkSync(elsewhere, join(dir, "sub", "link"));
    removeTree(dir);
    expect(existsSync(join(elsewhere, "keep"))).toBe(true);
  });
});
