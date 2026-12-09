/**
 * Structural guards that the companion page never starts a call because of its URL. Nothing the
 * project ships opens the page with an `autostart` request (a text tripwire, not a barrier), and
 * the page entry reads the address bar only through a short allow-list: the transport (fragment),
 * the user's name (query), writing the query back unchanged and matching the phone's tab entry.
 * A local page starts a call only
 * for a placement the bridge is waiting on.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SHIPPED = [
  join(ROOT, "agent-plugins", "agentvox"),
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

describe("page entry point", () => {
  const main = readFileSync(join(ROOT, "packages", "server", "src", "web", "main.ts"), "utf8");

  /** Every place the entry reads the page's address, as the trimmed source line. */
  function urlReads(): string[] {
    return main
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .filter((line) => /\b(location\s*\.\s*(search|hash|href)|URLSearchParams|searchParams|document\s*\.\s*(URL|location))|\blocation\s*\[/.test(line))
      .map((line) => line.trim());
  }

  it("reads only the transport address, the tab's mailbox identity and the user's name", () => {
    expect(urlReads()).toEqual([
      'const pageAddress = new URL(`${location.protocol}//${location.host}${location.pathname}${location.search}${location.hash}`);',
      'const reloadedPhone = servedAsRemotePage && location.hash === "" && phone.entry !== null;',
      "location.hash,",
      "userNameFromSearch(location.search),",
      'history.replaceState(null, "", location.pathname + location.search);',
    ]);
  });
});
