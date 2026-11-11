/**
 * The guard that keeps every automation Chrome on the shared, always-muted launcher.
 *
 * @see https://peter.sh/experiments/chromium-command-line-switches/#mute-audio
 */
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { findChromeLaunchBypasses, LAUNCHER, scanTrackedFiles } from "./check-chrome-launch-guard.ts";

/** One planted bypass per pattern the guard claims to catch: [file it sits in, the offending line]. */
const PLANTED_BYPASSES: readonly (readonly [string, string])[] = [
  ["a.mjs", 'spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", args)'],
  ["a.ts", 'const p = "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary";'],
  ["a.ts", 'const p = "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";'],
  ["a.ts", 'const p = "/Applications/Chromium.app/Contents/MacOS/Chromium";'],
  ["a.ts", 'const p = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";'],
  ["a.ts", 'const p = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";'],
  ["run.sh", "/Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --version"],
  ["a.ts", 'const args = ["--headless=new", "about:blank"];'],
  ["a.ts", 'const a = "--remote-debugging-port=0";'],
  ["a.ts", 'const a = "--use-fake-device-for-media-stream";'],
  ["a.ts", 'execFileSync("google-chrome", ["--version"])'],
  ["a.ts", "spawn('chromium', [])"],
  ["a.ts", 'await execa("chromium-browser", ["about:blank"]);'],
  ["a.ts", "await execaCommand(`microsoft-edge about:blank`);"],
  ["a.py", 'subprocess.run(["google-chrome", "about:blank"])'],
  ["run.sh", "google-chrome --user-data-dir=/tmp/p about:blank"],
  ["run.sh", "chromium about:blank &"],
  ["run.sh", 'open -a "Google Chrome" --args --foo'],
  ["run.sh", "open -a Google\\ Chrome"],
  ["run.sh", "open -na 'Google Chrome Canary'"],
  ["run.sh", 'open -a "Google Chrome for Testing"'],
  ["run.sh", 'open -a "Chromium"'],
  ["run.sh", 'open -a "Microsoft Edge"'],
  ["run.sh", 'open -a "Brave Browser"'],
  ["run.sh", "open -b com.google.Chrome"],
  ["run.sh", "open -b com.brave.Browser http://x"],
  ["Makefile", "\topen -a 'Google Chrome' http://127.0.0.1:1"],
  ["a.ts", 'execFileSync("open", ["-a", "Google Chrome", "--args", "--foo"]);'],
  ["a.tsx", 'spawn("open", ["-a", "Google Chrome", url]);'],
  ["a.ts", 'spawn("open", ["-na", "Google Chrome Canary"]);'],
  ["a.tsx", 'spawn("open", ["-b", "com.google.Chrome", url]);'],
  ["a.ts", "spawn('open', ['-n', '-a', 'Brave Browser']);"],
  ["a.ts", 'await $.process.run(["open", "-a", "Microsoft Edge", url]);'],
  ["a.tsx", 'await $.process.run(["open", "-b", "com.microsoft.edgemac", url]);'],
  ["a.ts", 'await $.process.run(["open", "-a", "Arc", url]);'],
  ["a.ts", 'spawn("open", ["-b", "company.thebrowser.Browser"]);'],
  ["run.sh", "open -a Arc"],
  ["a.ts", 'const p = "/Applications/Microsoft Edge.app/Contents/MacOS/msedge";'],
  ["a.ts", 'execFileSync("msedge", ["about:blank"]);'],
  ["a.tsx", 'import puppeteer from "puppeteer";'],
  ["a.jsx", 'import { chromium } from "playwright";'],
  ["a.cjs", 'const { launch } = require("chrome-launcher");'],
  ["a.js", 'const c = await import("puppeteer-core");'],
  ["a.ts", 'import CDP from "chrome-remote-interface";'],
  ["a.ts", 'import { chromium } from "playwright-core";'],
  ["a.py", "from playwright.sync_api import sync_playwright"],
  ["a.ts", "const chrome = process.env.VOX_E2E_CHROME;"],
  ["package.json", '    "check:browser": "google-chrome --headless about:blank",'],
  ["ci.yml", "        run: /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --version"],
  ["ci.yaml", "      - run: open -a 'Google Chrome'"],
];

describe("findChromeLaunchBypasses", () => {
  it.each(PLANTED_BYPASSES)("refuses a planted bypass in %s: %s", (file, line) => {
    expect(findChromeLaunchBypasses(`pkg/${file}`, `x\n${line}\n`)).toEqual([{ file: `pkg/${file}`, line: 2, text: line.trim() }]);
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

  it("leaves alone opening a url or file in the default handler, in array or shell form", () => {
    expect(findChromeLaunchBypasses("pkg/a.ts", 'await $.process.run(["open", url]);')).toEqual([]);
    expect(findChromeLaunchBypasses("pkg/a.tsx", 'spawn("open", ["-a", "TextEdit", file]);')).toEqual([]);
    expect(findChromeLaunchBypasses("pkg/a.ts", 'execFileSync("open", ["-R", path]);')).toEqual([]);
    expect(findChromeLaunchBypasses("pkg/run.sh", "open http://127.0.0.1:1/")).toEqual([]);
  });

  it("leaves alone prose that mentions a browser, and lockfiles", () => {
    expect(findChromeLaunchBypasses("pkg/pnpm-lock.yaml", "  puppeteer: 1.0.0\n  from \"playwright\"")).toEqual([]);
    expect(findChromeLaunchBypasses("pkg/a.ts", "// open the page in Chrome or Chromium to see it")).toEqual([]);
    expect(findChromeLaunchBypasses("pkg/a.ts", 'const label = "Chrome";')).toEqual([]);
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
