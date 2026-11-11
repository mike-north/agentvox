/**
 * Guards the rule that the bridge has no built-in user: a call's user is named only by the page
 * that starts it (`?user=`), and is "the user" otherwise. The name the project was first written
 * for must not creep back into anything the package ships: its sources, the workspace packages
 * bundled into it (`@agtvox/contracts`), its static page assets or its `vox` script.
 *
 * This is the product half of a rule with an editorial half: `scripts/check-public-names.ts` keeps
 * the name out of the repository's prose, comments and tests. This test says why shipped code is
 * clear of it (there is no built-in user) and holds even where that script's allowlist allows a
 * byline; the script covers everything that is not shipped.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FORMER_BUILT_IN_USER_NAME } from "./support/former-user-name.js";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
/** Source of `@agtvox/contracts`, which the build bundles into this package's `dist/`. */
const CONTRACTS_SRC = fileURLToPath(new URL("../../contracts/src", import.meta.url));
/** The workspace's `packages/` directory, so each case is named by a short, machine-independent path. */
const PACKAGES_DIR = fileURLToPath(new URL("../..", import.meta.url));

/** Build output in `public/`, generated from `src/` and not tracked. */
const BUILD_OUTPUT = new Set(["main.js", "main.js.map", "remote.html"]);

/** Every file under `dir`, recursively, as absolute paths. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

describe("no built-in user name", () => {
  const shipped = [
    ...filesUnder(join(PACKAGE_ROOT, "src")),
    ...filesUnder(join(PACKAGE_ROOT, "public")).filter(
      (path) => !BUILD_OUTPUT.has(path.split("/").at(-1) ?? ""),
    ),
    ...filesUnder(join(PACKAGE_ROOT, "bin")),
    ...filesUnder(CONTRACTS_SRC),
  ];

  it("finds the shipped sources to check", () => {
    expect(shipped.some((path) => path.endsWith("/src/openai/prompt.ts"))).toBe(true);
    expect(shipped.some((path) => path.endsWith("/contracts/src/tools.ts"))).toBe(true);
  });

  it.each(shipped.map((path) => [relative(PACKAGES_DIR, path), path]))(
    "%s never names the former built-in user",
    (_label, path) => {
      expect(readFileSync(path, "utf8")).not.toMatch(
        new RegExp(`\\b${FORMER_BUILT_IN_USER_NAME}\\b`),
      );
    },
  );
});
