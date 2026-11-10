/**
 * Structural guard: nothing the project ships opens the companion page with an `autostart`
 * request. A local page starts a call only for a placement the bridge is waiting on, so an opener
 * that asked for autostart would be asking for something the page no longer honors.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SHIPPED = [
  join(ROOT, "agent-plugins", "vox"),
  join(ROOT, "packages", "server", "src"),
  join(ROOT, "packages", "server", "public"),
  join(ROOT, "packages", "server", "bin"),
];
const SKIPPED_DIRS = new Set(["node_modules", "dist"]);
const TEST_FILE = /(\.test\.|\.spec\.)/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIPPED_DIRS.has(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return TEST_FILE.test(name) || /\.(png|ico|woff2?)$/.test(name) ? [] : [path];
  });
}

describe("shipped page openers", () => {
  it("never request autostart", () => {
    const offenders = SHIPPED.flatMap(files).filter((path) => {
      const text = readFileSync(path, "utf8");
      // main.js is build output of src/web; the source is checked directly.
      return /autostart/i.test(text) && !path.endsWith("main.js");
    });
    expect(offenders.map((p) => relative(ROOT, p))).toEqual([]);
  });
});
