/**
 * The guard that keeps every automation Chrome on the shared, always-muted launcher.
 *
 * @see https://peter.sh/experiments/chromium-command-line-switches/#mute-audio
 */
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { findChromeLaunchBypasses, LAUNCHER, scanTrackedFiles } from "./check-chrome-launch-guard.ts";

describe("findChromeLaunchBypasses", () => {
  it.each([
    'spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", args)',
    'const args = ["--headless=new", "about:blank"];',
    'const a = "--remote-debugging-port=0";',
    'const a = "--use-fake-device-for-media-stream";',
    'execFileSync("google-chrome", ["--version"])',
    "spawn('chromium', [])",
  ])("refuses a planted bypass: %s", (line) => {
    expect(findChromeLaunchBypasses("packages/server/test/rogue.mjs", `x\n${line}\n`)).toEqual([
      { file: "packages/server/test/rogue.mjs", line: 2, text: line },
    ]);
  });

  it("allows the launcher itself", () => {
    expect(findChromeLaunchBypasses(LAUNCHER, 'spawn(CHROME_PATH, ["--headless=new", "--remote-debugging-port=0"])')).toEqual([]);
  });

  // Product code addressing the user's own Chrome by name (as browser-tabs.ts does in AppleScript)
  // is not an automation launch.
  it("leaves alone code that only names the app, not the binary", () => {
    const text = 'const script = `tell application "Google Chrome" to get URL of every tab`;\nconst bundle = "Google Chrome";';
    expect(findChromeLaunchBypasses("packages/server/src/host/browser-tabs.ts", text)).toEqual([]);
  });

  it("ignores files that are not code", () => {
    expect(findChromeLaunchBypasses("docs/notes.md", "run chrome with --headless")).toEqual([]);
  });
});

describe("this repository", () => {
  it("starts Chrome only through the launcher", async () => {
    expect(await scanTrackedFiles(resolve(import.meta.dirname, ".."))).toEqual([]);
  });
});
