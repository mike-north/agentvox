/**
 * Unit tests for raising the companion tab through the browser's AppleScript dictionary,
 * with the command runner recorded so no real browser is touched.
 */
import { describe, expect, it } from "vitest";
import type { RunCommand } from "../../src/claude/run-command.js";
import { focusPage } from "../../src/host/browser-tabs.js";

const URL = "http://127.0.0.1:7331";

/** A runner that reports `running` browsers and `focusable` ones (those holding the page). */
function fakeRun(running: string[], focusable: string[]): { run: RunCommand; calls: string[][] } {
  const calls: string[][] = [];
  const run: RunCommand = (file, args) => {
    calls.push([file, ...args]);
    if (file === "pgrep") {
      const app = args[1] ?? "";
      return running.includes(app) ? Promise.resolve("123\n") : Promise.reject(new Error("pgrep failed"));
    }
    if (file === "osascript") {
      const app = args.length === 5 ? (args[2] ?? "") : "Safari";
      return focusable.includes(app) ? Promise.resolve("focused\n") : Promise.reject(new Error("no tab"));
    }
    return Promise.reject(new Error(`unexpected ${file}`));
  };
  return { run, calls };
}

describe("focusPage", () => {
  it("raises the tab in the first running browser that has the page", async () => {
    const { run, calls } = fakeRun(["Google Chrome", "Safari"], ["Google Chrome"]);
    expect(await focusPage(URL, run, "darwin")).toBe(true);
    const scripted = calls.filter((c) => c[0] === "osascript");
    expect(scripted).toHaveLength(1);
    expect(scripted[0]?.slice(-3)).toEqual(["Google Chrome", URL, "see other tab"]);
  });

  it("skips browsers that are not running and falls through to Safari", async () => {
    const { run, calls } = fakeRun(["Safari"], ["Safari"]);
    expect(await focusPage(URL, run, "darwin")).toBe(true);
    expect(calls.filter((c) => c[0] === "osascript")).toHaveLength(1);
    expect(calls.find((c) => c[0] === "osascript")?.slice(-2)).toEqual([URL, "see other tab"]);
  });

  it("reports false when no running browser holds the page", async () => {
    const { run } = fakeRun(["Google Chrome", "Safari"], []);
    expect(await focusPage(URL, run, "darwin")).toBe(false);
  });

  it("reports false without asking anything off macOS", async () => {
    const { run, calls } = fakeRun(["Google Chrome"], ["Google Chrome"]);
    expect(await focusPage(URL, run, "linux")).toBe(false);
    expect(calls).toEqual([]);
  });
});
