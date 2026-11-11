/**
 * Tests for the per-file temp scope (`test-temp/`): everything a test file makes under the OS temp
 * directory is removed when the file ends, and a file that leaves a directory the scope cannot
 * reap fails instead of leaking it into the user's temp directory.
 *
 * Scenarios that must end in a failed file run in a separate vitest process
 * (`test-temp-fixtures/`), with `TMPDIR` pointed at a directory this file owns, so the real temp
 * directory is never touched.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { removeTree } from "./test-temp/temp-scope.ts";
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
      env: { ...process.env, TMPDIR: fixtureTmp, VOX_TEST_REAL_TMPDIR: fixtureTmp, FIXTURE_REPORT: report, FIXTURE_OUTSIDE_PARENT: outsideParent },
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
