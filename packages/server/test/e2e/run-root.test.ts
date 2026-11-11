/**
 * The call loop's per-run root: made short and owner-only with a named owner and a `tmp/`, and
 * swept only when no live run owns it and it is older than a run can last.
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { makeRunRoot, markRunRootKept, RUN_ROOT_PREFIX, sweepStaleRunRoots } from "../../e2e/harness/run-root.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const MIN_AGE_MS = 10 * 60_000;
const DEAD = 999_999_001;
const LIVE = 999_999_002;

/** A root in `parent` as a run of `owner` leaves it, last touched `ageMs` before NOW. */
function rootOwnedBy(parent: string, name: string, owner: number | null, ageMs: number): string {
  const root = join(parent, `${RUN_ROOT_PREFIX}${name}`);
  mkdirSync(root);
  if (owner !== null) writeFileSync(join(root, "owner.json"), JSON.stringify({ pid: owner }));
  const when = new Date(NOW - ageMs);
  utimesSync(root, when, when);
  return root;
}

const deps = (parent: string, keep: string[] = []) => ({ parent, now: NOW, minAgeMs: MIN_AGE_MS, isRunning: (pid: number) => pid === LIVE, keep });

describe("makeRunRoot", () => {
  it("makes an owner-only root under the parent with its owner named and an owner-only tmp inside", () => {
    const parent = scratchDir("agentvox-e2e-roots-");
    const { root, tmp } = makeRunRoot(4242, parent);
    expect(root).toContain(RUN_ROOT_PREFIX);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(tmp).toBe(join(root, "tmp"));
    expect(statSync(tmp).mode & 0o777).toBe(0o700);
    expect(existsSync(join(root, "owner.json"))).toBe(true);
  });
});

describe("sweepStaleRunRoots", () => {
  it("removes an old root whose owner is not running", () => {
    const parent = scratchDir("agentvox-e2e-roots-");
    const stale = rootOwnedBy(parent, "dead", DEAD, MIN_AGE_MS + 1);
    expect(sweepStaleRunRoots(deps(parent))).toEqual([stale]);
    expect(existsSync(stale)).toBe(false);
  });

  it("removes an old root with no readable owner", () => {
    const parent = scratchDir("agentvox-e2e-roots-");
    const stale = rootOwnedBy(parent, "noowner", null, MIN_AGE_MS + 1);
    expect(sweepStaleRunRoots(deps(parent))).toEqual([stale]);
  });

  it("keeps a root whose owner is still running, however old", () => {
    const parent = scratchDir("agentvox-e2e-roots-");
    const live = rootOwnedBy(parent, "live", LIVE, 10 * MIN_AGE_MS);
    expect(sweepStaleRunRoots(deps(parent))).toEqual([]);
    expect(existsSync(live)).toBe(true);
  });

  it("keeps a root younger than the deadline even when its owner is gone", () => {
    const parent = scratchDir("agentvox-e2e-roots-");
    const young = rootOwnedBy(parent, "young", DEAD, MIN_AGE_MS - 1000);
    expect(sweepStaleRunRoots(deps(parent))).toEqual([]);
    expect(existsSync(young)).toBe(true);
  });

  it("keeps a root its owner marked kept (--keep), however old and with its owner gone", () => {
    const parent = scratchDir("agentvox-e2e-roots-");
    const kept = rootOwnedBy(parent, "kept", DEAD, 10 * MIN_AGE_MS);
    markRunRootKept(kept);
    const old = new Date(NOW - 10 * MIN_AGE_MS);
    utimesSync(kept, old, old);
    expect(sweepStaleRunRoots(deps(parent))).toEqual([]);
    expect(existsSync(kept)).toBe(true);
  });

  it("keeps the roots it is told to keep", () => {
    const parent = scratchDir("agentvox-e2e-roots-");
    const mine = rootOwnedBy(parent, "mine", DEAD, MIN_AGE_MS + 1);
    expect(sweepStaleRunRoots(deps(parent, [mine]))).toEqual([]);
    expect(existsSync(mine)).toBe(true);
  });

  it("leaves entries without the prefix, files and symlinks alone, following no link", () => {
    const parent = scratchDir("agentvox-e2e-roots-");
    const other = join(parent, "something-else");
    mkdirSync(other);
    const target = mkdtempSync(join(tmpdir(), "agentvox-e2e-target-"));
    writeFileSync(join(target, "precious"), "x");
    const link = join(parent, `${RUN_ROOT_PREFIX}link`);
    symlinkSync(target, link);
    const old = new Date(NOW - 10 * MIN_AGE_MS);
    utimesSync(other, old, old);
    expect(sweepStaleRunRoots(deps(parent))).toEqual([]);
    expect(existsSync(other)).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(join(target, "precious"))).toBe(true);
    rmSync(target, { recursive: true, force: true });
  });
});
