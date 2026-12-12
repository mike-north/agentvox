/**
 * Unit tests for raising the companion tab through the browser's AppleScript dictionary,
 * with the command runner recorded so no real browser is touched.
 * @see ../../../../docs/superpowers/specs/2026-12-09-ready-call.md
 */
import { describe, expect, it } from "vitest";
import type { RunCommand } from "../../src/claude/run-command.js";
import { focusPage } from "../../src/host/browser-tabs.js";

/** The bridge origin and the canonical address of its companion page. */
const ORIGIN = "http://127.0.0.1:4700";
const PAGE_URL = `${ORIGIN}/`;

/** Supplies browser tabs in selection order and records which tab the script would raise. */
function fakeRun(
  running: readonly string[],
  tabsByBrowser: Readonly<Record<string, readonly string[]>>,
  titles: Readonly<Record<string, string>> = {},
): { run: RunCommand; calls: string[][]; focusedTabs: string[] } {
  const calls: string[][] = [];
  const focusedTabs: string[] = [];
  const run: RunCommand = (file, args) => {
    calls.push([file, ...args]);
    if (file === "pgrep") {
      const app = args[1] ?? "";
      return running.includes(app) ? Promise.resolve("123\n") : Promise.reject(new Error("pgrep failed"));
    }
    if (file === "osascript") {
      const chromium = running.includes(args[2] ?? "");
      const app = chromium ? (args[2] ?? "") : "Safari";
      const urlIndex = chromium ? 3 : 2;
      const target = args[urlIndex];
      if (target === undefined) return Promise.reject(new Error("no target"));
      const checksPagePath = args[1]?.includes("if my isCompanionPage(") === true;
      const skipTitles = ["duplicateTitle", "endedTitle"].flatMap((argument, index) => {
        const title = args[urlIndex + 1 + index];
        return title !== undefined && args[1]?.includes(`tabTitle does not contain ${argument}`) === true ? [title] : [];
      });
      const requiredTitle = args[1]?.includes('requiredTitle is "" or tabTitle is requiredTitle') === true ? args[urlIndex + 3] : undefined;
      const tab = tabsByBrowser[app]?.find((url) => {
        if (!url.startsWith(target)) return false;
        if (skipTitles.some((title) => titles[url]?.includes(title))) return false;
        if (requiredTitle !== undefined && requiredTitle !== "" && titles[url] !== requiredTitle) return false;
        return !checksPagePath || ["/", "/index.html"].includes(new URL(url).pathname);
      });
      if (tab === undefined) return Promise.reject(new Error("no tab"));
      focusedTabs.push(tab);
      return Promise.resolve("focused\n");
    }
    return Promise.reject(new Error(`unexpected ${file}`));
  };
  return { run, calls, focusedTabs };
}

describe("focusPage", () => {
  it("raises the tab in the first running browser that has the page", async () => {
    const { run, calls } = fakeRun(["Google Chrome", "Safari"], { "Google Chrome": [PAGE_URL] });
    expect(await focusPage(ORIGIN, run, "darwin")).toBe(true);
    const scripted = calls.filter((c) => c[0] === "osascript");
    expect(scripted).toHaveLength(1);
    expect(scripted[0]?.slice(3, 6)).toEqual(["Google Chrome", PAGE_URL, "see other tab"]);
  });

  it("skips browsers that are not running and falls through to Safari", async () => {
    const { run, calls } = fakeRun(["Safari"], { Safari: [`${PAGE_URL}#call`] });
    expect(await focusPage(ORIGIN, run, "darwin")).toBe(true);
    expect(calls.filter((c) => c[0] === "osascript")).toHaveLength(1);
    expect(calls.find((c) => c[0] === "osascript")?.slice(3, 5)).toEqual([PAGE_URL, "see other tab"]);
  });

  it.each(["Google Chrome", "Safari"])("skips ended companion tabs so a fresh tab can open in %s", async (app) => {
    const { run, focusedTabs } = fakeRun([app], { [app]: [PAGE_URL] }, { [PAGE_URL]: "Agent Vox · call ended" });
    expect(await focusPage(ORIGIN, run, "darwin")).toBe(false);
    expect(focusedTabs).toEqual([]);
  });

  it.each(["Google Chrome", "Safari"])("raises the callable tab instead of an unmarked pre-upgrade tab in %s", async (app) => {
    const callable = `${PAGE_URL}index.html`;
    const { run, focusedTabs } = fakeRun([app], { [app]: [PAGE_URL, callable] }, {
      [PAGE_URL]: "Agent Vox", [callable]: "Agent Vox · ready to call",
    });
    expect(await focusPage(ORIGIN, run, "darwin", true)).toBe(true);
    expect(focusedTabs).toEqual([callable]);
  });

  it.each(["Google Chrome", "Safari"])("requires a tab that observed the placement in %s", async (app) => {
    const old = fakeRun([app], { [app]: [PAGE_URL] }, { [PAGE_URL]: "Agent Vox · ready to call" });
    expect(await focusPage(ORIGIN, old.run, "darwin", "placement")).toBe(false);
    const current = fakeRun([app], { [app]: [PAGE_URL] }, { [PAGE_URL]: "Agent Vox · incoming call" });
    expect(await focusPage(ORIGIN, current.run, "darwin", "placement")).toBe(true);
  });

  it.each(["Google Chrome", "Safari"])("skips a tab on a different bridge with a shared port prefix in %s", async (app) => {
    const companionTab = `${PAGE_URL}?user=Ada`;
    const { run, focusedTabs } = fakeRun([app], { [app]: ["http://127.0.0.1:47001/", companionTab] });
    expect(await focusPage(ORIGIN, run, "darwin")).toBe(true);
    expect(focusedTabs).toEqual([companionTab]);
  });

  it.each(["Google Chrome", "Safari"])("skips other paths on the same bridge in %s", async (app) => {
    const companionTab = `${PAGE_URL}index.html?user=Ada#call`;
    const { run, focusedTabs } = fakeRun([app], { [app]: [`${PAGE_URL}api/surface/snapshot`, companionTab] });
    expect(await focusPage(ORIGIN, run, "darwin")).toBe(true);
    expect(focusedTabs).toEqual([companionTab]);
  });

  it("reports false when no running browser holds the page", async () => {
    const { run } = fakeRun(["Google Chrome", "Safari"], {});
    expect(await focusPage(ORIGIN, run, "darwin")).toBe(false);
  });

  it("reports false without asking anything off macOS", async () => {
    const { run, calls } = fakeRun(["Google Chrome"], { "Google Chrome": [PAGE_URL] });
    expect(await focusPage(ORIGIN, run, "linux")).toBe(false);
    expect(calls).toEqual([]);
  });
});
