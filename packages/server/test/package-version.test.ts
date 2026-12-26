/**
 * Tests for finding the running package's version from wherever its code sits: `src/` under tsx
 * and vitest, `dist/` and `dist/mcp/` once bundled, or a split chunk under `dist/chunks/`.
 *
 * @see https://docs.npmjs.com/cli/v11/configuring-npm/package-json#version
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readPackageIdentity, readPackageVersion, staleBuildNote, versionFromNearestPackage } from "../src/package-version.js";

function tempTree(files: Readonly<Record<string, unknown>>, dirs: readonly string[]): string {
  const root = mkdtempSync(join(tmpdir(), "agentvox-version-"));
  for (const dir of dirs) mkdirSync(join(root, dir), { recursive: true });
  for (const [path, json] of Object.entries(files)) writeFileSync(join(root, path), JSON.stringify(json));
  return root;
}

describe("versionFromNearestPackage", () => {
  it("finds the named package's version from a directory two levels below it", () => {
    const tmp = tempTree({ "a/package.json": { name: "agentvox", version: "0.7.1" } }, ["a/dist/mcp"]);

    expect(versionFromNearestPackage(join(tmp, "a/dist/mcp"), "agentvox")).toBe("0.7.1");
  });

  it("skips a package.json with another name on the way up", () => {
    const tmp = tempTree(
      { "a/package.json": { name: "agentvox", version: "0.7.1" }, "a/dist/package.json": { name: "not-it", version: "9.9.9" } },
      ["a/dist/chunks"],
    );

    expect(versionFromNearestPackage(join(tmp, "a/dist/chunks"), "agentvox")).toBe("0.7.1");
  });

  it("is null when the nearest package.json has another name and none above it matches", () => {
    const tmp = tempTree({ "b/package.json": { name: "someone-else", version: "1.2.3" } }, ["b/dist"]);

    expect(versionFromNearestPackage(join(tmp, "b/dist"), "agentvox")).toBeNull();
  });

  it("is null when the matching package.json has no string version", () => {
    const tmp = tempTree({ "c/package.json": { name: "agentvox" } }, ["c/dist"]);

    expect(versionFromNearestPackage(join(tmp, "c/dist"), "agentvox")).toBeNull();
  });
});

describe("readPackageVersion", () => {
  it("source execution reports a manifest version without fabricating build mismatch metadata", () => {
    expect(readPackageIdentity()).toEqual({ version: readPackageVersion() });
  });

  it("reports this package's package.json version from source", async () => {
    const { default: pkg } = (await import("../package.json", { with: { type: "json" } })) as { default: { version: string } };

    expect(readPackageVersion()).toBe(pkg.version);
  });
});

describe("staleBuildNote", () => {
  it("is silent when the build and its package agree, or when running from source", () => {
    expect(staleBuildNote({ version: "0.7.0" })).toBeNull();
  });

  // Regression: a checkout updated without a rebuild ran old code with no sign of it.
  it("names both versions and the rebuild when the package moved on", () => {
    expect(staleBuildNote({ version: "0.6.2", sourceVersion: "0.7.0" })).toBe(
      "this vox was built as 0.6.2, but its package is now 0.7.0; run pnpm build to use the code in this checkout",
    );
  });
});
