/**
 * Tests for narrowing the bridge's private files: group and other access is removed without
 * granting the owner anything new, a read-only file stays read-only, nothing happens to a private
 * path or a missing one, and the directory helper creates owner-only directories.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensurePrivateDir, grantsOthersAccess, makePrivate } from "../src/private-files.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vox-private-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const mode = (path: string): number => statSync(path).mode & 0o777;

function fileWith(name: string, fileMode: number): string {
  const path = join(root, name);
  writeFileSync(path, "x");
  chmodSync(path, fileMode);
  return path;
}

describe("makePrivate", () => {
  it("removes group and other access from a file", () => {
    const path = fileWith("a", 0o644);
    expect(makePrivate(path)).toBe(true);
    expect(mode(path)).toBe(0o600);
  });

  // Regression: a fixed mode of 0600 gave a deliberately read-only file (0400, from a dotfiles
  // tool) owner write access it did not have.
  it("never grants the owner anything: a read-only file stays read-only", () => {
    const path = fileWith("b", 0o444);
    expect(makePrivate(path)).toBe(true);
    expect(mode(path)).toBe(0o400);
  });

  it("narrows a directory to the owner's access", () => {
    const path = join(root, "d");
    mkdirSync(path, { mode: 0o755 });
    chmodSync(path, 0o755);
    expect(makePrivate(path)).toBe(true);
    expect(mode(path)).toBe(0o700);
  });

  it("leaves a private path, and a missing one, alone", () => {
    const path = fileWith("c", 0o600);
    expect(makePrivate(path)).toBe(false);
    expect(mode(path)).toBe(0o600);
    expect(makePrivate(join(root, "missing"))).toBe(false);
  });
});

describe("grantsOthersAccess", () => {
  it("is true for any group or other permission bit, including write and execute", () => {
    for (const bits of [0o640, 0o604, 0o620, 0o601, 0o710]) expect(grantsOthersAccess(fileWith(`m${bits.toString(8)}`, bits))).toBe(true);
  });

  it("is false for an owner-only or missing path", () => {
    expect(grantsOthersAccess(fileWith("p", 0o400))).toBe(false);
    expect(grantsOthersAccess(join(root, "missing"))).toBe(false);
  });
});

describe("ensurePrivateDir", () => {
  it("creates a directory and its new parents owner-only", () => {
    ensurePrivateDir(join(root, "a", "b"));
    expect(mode(join(root, "a"))).toBe(0o700);
    expect(mode(join(root, "a", "b"))).toBe(0o700);
  });

  it("narrows an existing directory only when asked to", () => {
    const path = join(root, "keep");
    mkdirSync(path, { mode: 0o755 });
    chmodSync(path, 0o755);
    ensurePrivateDir(path);
    expect(mode(path)).toBe(0o755);
    ensurePrivateDir(path, { narrowExisting: true });
    expect(mode(path)).toBe(0o700);
  });
});
