/**
 * The call loop's bridge runs in the runner's own process, outside the scratch session's guards,
 * so it must never automate the developer's browsers: its command runner refuses the programs the
 * bridge uses to find and raise browser tabs, and runs everything else unchanged. With it, a tab
 * search (as `ready` makes) finds nothing and starts no program.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { describe, expect, it } from "vitest";
import { withoutBrowserAutomation } from "../../e2e/harness/bridge.js";
import type { CommandRunner } from "../../src/claude/run-command.js";
import { focusPage } from "../../src/host/browser-tabs.js";

function recordingRunner(): { runner: CommandRunner; ran: string[]; closed: () => boolean } {
  const ran: string[] = [];
  let closed = false;
  return {
    ran,
    closed: () => closed,
    runner: {
      run: (file, args) => {
        ran.push([file, ...args].join(" "));
        // What a browser's tab search prints when it raised the tab, so only the wrapper keeps it from raising one.
        return Promise.resolve("focused");
      },
      close: () => {
        closed = true;
        return Promise.resolve();
      },
    },
  };
}

describe("the call loop bridge's command runner", () => {
  it.each(["pgrep", "osascript", "/usr/bin/pgrep", "/usr/bin/osascript"])("refuses %s without starting it", async (program) => {
    const inner = recordingRunner();
    await expect(withoutBrowserAutomation(inner.runner).run(program, ["-x", "Google Chrome"])).rejects.toThrow(/never automates the developer's browsers/);
    expect(inner.ran).toEqual([]);
  });

  it("runs every other command through the bridge's own runner, and closes it", async () => {
    const inner = recordingRunner();
    const wrapped = withoutBrowserAutomation(inner.runner);
    await expect(wrapped.run("claude", ["agents", "--json"])).resolves.toBe("focused");
    await wrapped.close();
    expect(inner.ran).toEqual(["claude agents --json"]);
    expect(inner.closed()).toBe(true);
  });

  it("bug: a tab search on macOS, as ready makes, raises nothing and runs no browser program", async () => {
    const inner = recordingRunner();
    const raised = await focusPage("http://127.0.0.1:47999", withoutBrowserAutomation(inner.runner).run, "darwin", "placement");
    expect(raised).toBe(false);
    expect(inner.ran).toEqual([]);
  });
});
