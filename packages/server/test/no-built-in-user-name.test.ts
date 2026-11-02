/**
 * Guards the rule that the bridge has no built-in user: a call's user is named only by the page
 * that starts it (`?user=`), and is "the user" otherwise. The name the project was first written
 * for must not creep back into anything the package ships: its sources, its static page assets
 * or its `vox` script.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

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
    ...filesUnder(join(PACKAGE_ROOT, "public")).filter((path) => !BUILD_OUTPUT.has(path.split("/").at(-1) ?? "")),
    ...filesUnder(join(PACKAGE_ROOT, "bin")),
  ];

  it("finds the shipped sources to check", () => {
    expect(shipped.some((path) => path.endsWith("/src/openai/prompt.ts"))).toBe(true);
  });

  it.each(shipped.map((path) => [path.slice(PACKAGE_ROOT.length)]))("%s never names Mike", (relative) => {
    expect(readFileSync(join(PACKAGE_ROOT, relative), "utf8")).not.toMatch(/\bMike\b/);
  });
});
