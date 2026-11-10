/**
 * The call loop's safety rails, checked without running a call: the scratch plugin copy reaches
 * only the run's port, the debug-log check refuses an enabled installed plugin, the launcher never
 * takes the live bridge's port, and the report's call time is measured from the bridge's events.
 *
 * These run in `pnpm test` (and CI) so a moved port constant in the plugin, which would leave a
 * loop run talking to the live bridge, fails here first.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LIVE_BRIDGE_PORT, startBridge } from "../../e2e/harness/bridge.js";
import { callMs } from "../../e2e/harness/report.js";
import { classifyStartScreen, copyPluginForPort, vetPluginCopies } from "../../e2e/harness/scratch-session.js";
import { freePort, portAnswers } from "../../e2e/harness/system.js";
import type { LoggedEvent } from "../../src/observability/events.js";

const CHECKOUT = resolve(import.meta.dirname, "../../../..");
const TEST_PORT = 47_123;

/** A minimal plugin tree holding the two places the real plugin names its bridge port. */
function fakePluginCheckout(hook: string, surface: string): string {
  const root = mkdtempSync(join(tmpdir(), "agentvox-e2e-plugin-"));
  mkdirSync(join(root, "agent-plugins/vox/scripts"), { recursive: true });
  mkdirSync(join(root, "agent-plugins/vox/hooks"), { recursive: true });
  writeFileSync(join(root, "agent-plugins/vox/scripts/bridge-hook.sh"), hook);
  writeFileSync(join(root, "agent-plugins/vox/hooks/surface.ts"), surface);
  return root;
}

const HOOK_LINE = 'ORIGIN="http://127.0.0.1:7331"';
const SURFACE_LINE = "export const BRIDGE_PORT = 7331;";

describe("the scratch plugin copy", () => {
  it("patches this checkout's real plugin to the run's port and leaves no 7331 in either file", () => {
    const dest = join(mkdtempSync(join(tmpdir(), "agentvox-e2e-copy-")), "plugin-vox");
    copyPluginForPort(CHECKOUT, dest, TEST_PORT);
    const hook = readFileSync(join(dest, "scripts/bridge-hook.sh"), "utf8");
    const surface = readFileSync(join(dest, "hooks/surface.ts"), "utf8");
    expect(hook).toContain(`ORIGIN="http://127.0.0.1:${String(TEST_PORT)}"`);
    expect(surface).toContain(`export const BRIDGE_PORT = ${String(TEST_PORT)};`);
    expect(hook).not.toContain("7331");
    expect(surface).not.toContain("7331");
  });

  it("refuses a plugin whose port constant moved, rather than copying it unpatched", () => {
    const root = fakePluginCheckout(HOOK_LINE, "export const BRIDGE_PORT: number = 7331;\n");
    const dest = join(root, "copy");
    expect(() => {
      copyPluginForPort(root, dest, TEST_PORT);
    }).toThrow(/expected "export const BRIDGE_PORT = 7331;" once in hooks\/surface\.ts, found 0/);
  });

  it("refuses a plugin that names the port twice in one patched file", () => {
    const root = fakePluginCheckout(`${HOOK_LINE}\n${HOOK_LINE}\n`, SURFACE_LINE);
    expect(() => {
      copyPluginForPort(root, join(root, "copy"), TEST_PORT);
    }).toThrow(/found 2/);
  });

  it("refuses a patched file that still names 7331 elsewhere", () => {
    const root = fakePluginCheckout(`${HOOK_LINE}\nFALLBACK=7331\n`, SURFACE_LINE);
    expect(() => {
      copyPluginForPort(root, join(root, "copy"), TEST_PORT);
    }).toThrow(/still names 7331/);
  });
});

describe("the debug-log isolation check", () => {
  const ours = "/tmp/run/plugin-vox";
  const enabledOurs = `[DEBUG] Read hooks.json for plugin vox (enabled=true): ${ours}/hooks/hooks.json`;
  const disabledInstalled =
    "[DEBUG] Read hooks.json for plugin vox (enabled=false; will NOT register, plugin is disabled): /Users/x/agentvox/agent-plugins/vox/hooks/hooks.json";

  it("accepts only the scratch copy enabled, and reports the installed copy as disabled", () => {
    expect(vetPluginCopies(`${enabledOurs}\n${disabledInstalled}\n`, ours)).toEqual([
      `debug log: vox enabled only at ${ours}/hooks/hooks.json`,
      "debug log: vox disabled at /Users/x/agentvox/agent-plugins/vox/hooks/hooks.json",
    ]);
  });

  it("refuses a run where the installed plugin is enabled too", () => {
    const installedOn = "[DEBUG] Read hooks.json for plugin vox (enabled=true): /Users/x/.claude/plugins/cache/agentvox/vox/0.4.0/hooks/hooks.json";
    expect(() => vetPluginCopies(`${enabledOurs}\n${installedOn}\n`, ours)).toThrow(/expected only the scratch copy/);
  });

  it("refuses a run where only the installed plugin is enabled", () => {
    const installedOn = "[DEBUG] Read hooks.json for plugin vox (enabled=true): /Users/x/agentvox/agent-plugins/vox/hooks/hooks.json";
    expect(() => vetPluginCopies(installedOn, ours)).toThrow(/expected only the scratch copy/);
  });

  it("refuses a log that never read a vox plugin", () => {
    expect(() => vetPluginCopies("[DEBUG] nothing here\n", ours)).toThrow(/expected only the scratch copy/);
  });

  it("does not take a sibling directory sharing the copy's prefix for the copy", () => {
    const sibling = `[DEBUG] Read hooks.json for plugin vox (enabled=true): ${ours}-other/hooks/hooks.json`;
    expect(() => vetPluginCopies(sibling, ours)).toThrow(/expected only the scratch copy/);
  });
});

describe("the launcher's ports", () => {
  it("never composes a bridge on the live bridge's port", async () => {
    await expect(startBridge({ checkout: CHECKOUT, port: LIVE_BRIDGE_PORT, eventsDir: tmpdir(), liveSessionDeps: null })).rejects.toThrow(/refusing port 7331/);
  });

  it("hands out a loopback port that nothing answers on, and never 7331", async () => {
    const port = await freePort();
    expect(port).not.toBe(LIVE_BRIDGE_PORT);
    expect(port).toBeGreaterThan(0);
    expect(await portAnswers(port)).toBe(false);
  });
});

/** A logged event with only the fields `callMs` reads. */
function event(kind: string, ts: string): LoggedEvent {
  return { v: 1, ts, seq: 0, run: "r", level: "info", src: "voice", kind, msg: "", data: {} } as unknown as LoggedEvent;
}

describe("the report's call time", () => {
  it("runs from the voice session starting to its end", () => {
    const events = [event("session.bound", "2026-11-10T10:00:00.000Z"), event("voice.started", "2026-11-10T10:00:05.000Z"), event("voice.ended", "2026-11-10T10:01:35.000Z")];
    expect(callMs(events)).toBe(90_000);
  });

  it("is zero when no call started", () => {
    expect(callMs([event("session.bound", "2026-11-10T10:00:00.000Z")])).toBe(0);
  });

  it("runs to the last event when the call never reported an end", () => {
    const events = [event("voice.started", "2026-11-10T10:00:00.000Z"), event("request.said", "2026-11-10T10:00:30.000Z")];
    expect(callMs(events)).toBe(30_000);
  });
});

describe("reading a fresh scratch session's screen", () => {
  // Bug: the trust dialog's own "❯ No, exit" was taken for the prompt, so the loop went on to bind
  // a session that was still waiting on the dialog, and failed with a confusing "no session matches".
  it("recognizes Claude Code's folder-trust dialog, never as the prompt", () => {
    const dialog = [
      " Accessing workspace:",
      "",
      " /tmp/checkout",
      "",
      " Quick safety check: Is this a project you created or one you trust?",
      "",
      " ❯ No, exit",
      "   Yes, I trust this folder",
    ].join("\n");
    expect(classifyStartScreen(dialog)).toBe("trust");
  });

  it("recognizes the prompt of a session that is ready", () => {
    expect(classifyStartScreen("────\n❯ Try \"fix lint errors\"\n────\n  ⏸ manual mode on")).toBe("ready");
  });

  it("reports neither while the session is still starting", () => {
    expect(classifyStartScreen(" ▐▛███▛█   Claude Code v2.1.322\n")).toBeNull();
  });
});
