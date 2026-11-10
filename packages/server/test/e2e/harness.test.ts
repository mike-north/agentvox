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
import { callMs, renderReport, type ScenarioResult } from "../../e2e/harness/report.js";
import type { GuardRecord } from "../../e2e/harness/port-guard.js";
import {
  classifyStartScreen,
  copyPluginForPort,
  livePortMentions,
  scratchMcpConfig,
  scratchSettings,
  trustSelectionIsYes,
  vetGuardCoverage,
  vetPluginCopies,
} from "../../e2e/harness/scratch-session.js";
import { freePort, invocationDir, portAnswers } from "../../e2e/harness/system.js";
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
    }).toThrow(/still names 7331: scripts\/bridge-hook\.sh: FALLBACK=7331/);
  });

  // Review finding: only the two patched files were checked, so a new script hard-coding the
  // live port would have been copied unpatched and passed the isolation proof.
  it("refuses a runtime file outside the two patched ones that names 7331", () => {
    const root = fakePluginCheckout(HOOK_LINE, SURFACE_LINE);
    writeFileSync(join(root, "agent-plugins/vox/scripts/new-helper.sh"), 'curl -s "http://127.0.0.1:7331/api/health"\n');
    expect(() => {
      copyPluginForPort(root, join(root, "copy"), TEST_PORT);
    }).toThrow(/scripts\/new-helper\.sh: curl/);
  });

  it("allows 7331 in comments, release notes, tests and the known VOX_PORT default", () => {
    const root = fakePluginCheckout(`# reaches 7331 by default\n${HOOK_LINE}\n`, `// the band polls 7331\n${SURFACE_LINE}`);
    writeFileSync(join(root, "agent-plugins/vox/CHANGELOG.md"), "- moved to 7331\n");
    writeFileSync(join(root, "agent-plugins/vox/hooks/surface.test.ts"), 'const BRIDGE = "http://127.0.0.1:7331";\n');
    writeFileSync(join(root, "agent-plugins/vox/scripts/start-bridge.sh"), "  case $1 in '' | *[!0-9]*) echo 7331; return ;; esac\n    echo 7331\n");
    expect(() => {
      copyPluginForPort(root, join(root, "copy"), TEST_PORT);
    }).not.toThrow();
  });

  it("names the offending lines of a file and skips comment lines", () => {
    expect(livePortMentions("x.ts", "// 7331\n * 7331\nconst p = 7331;\n", 7331)).toEqual(["const p = 7331;"]);
    expect(livePortMentions("scripts/start-bridge.sh", "echo 7331\n", 7331)).toEqual([]);
    expect(livePortMentions("scripts/other.sh", "echo 7331\n", 7331)).toEqual(["echo 7331"]);
  });
});

describe("the scratch session's own settings", () => {
  const settings = scratchSettings({ guardCommand: "'/node' '/guard.ts' '/run/guard.json'", allow: ["Bash(git status:*)", "mcp__vox__say"] });

  it("turn the installed vox plugin off and allow only what the scenario names", () => {
    expect(settings["enabledPlugins"]).toEqual({ "vox@agentvox": false });
    expect(settings["permissions"]).toEqual({ allow: ["Bash(git status:*)", "mcp__vox__say"] });
  });

  it("run the port guard at session start and before every tool call", () => {
    const guard = [{ type: "command", command: "'/node' '/guard.ts' '/run/guard.json'", timeout: 30 }];
    expect(settings["hooks"]).toEqual({ SessionStart: [{ hooks: guard }], PreToolUse: [{ matcher: "*", hooks: guard }] });
  });

  it("hold nothing else", () => {
    expect(Object.keys(settings).sort()).toEqual(["enabledPlugins", "hooks", "permissions"]);
  });
});

describe("the scratch session's MCP servers", () => {
  // Bug: vox mcp runs `node` from its PATH, and the session's PATH (hc's daemon's) had none, so
  // the server closed at start and the say tool never appeared.
  it("are the checkout's vox mcp on the run's port, with node on its PATH, when the run checks the say tool", () => {
    expect(scratchMcpConfig("/co", TEST_PORT, "mcp", "/node/bin")).toEqual({
      mcpServers: { vox: { command: "/co/packages/server/bin/vox", args: ["mcp"], env: { VOX_PORT: String(TEST_PORT), PATH: "/node/bin:/usr/bin:/bin" } } },
    });
  });

  it("are none when the run checks vox say on the command line", () => {
    expect(scratchMcpConfig("/co", TEST_PORT, "cli", "/node/bin")).toEqual({ mcpServers: {} });
  });
});

describe("the guard's coverage of a session", () => {
  const started: GuardRecord = { event: "SessionStart", sessionId: "s1", envFile: "/e", voxPort: "1" };
  const passed = (id: string): GuardRecord => ({ event: "PreToolUse", sessionId: "s1", toolUseId: id, tool: "Bash", input: "git status", allow: true, reason: null });
  const debug = "[INFO] [Stall] tool_dispatch_start tool=Bash toolUseId=toolu_A permissionDecisionMs=6\n[INFO] [Stall] tool_dispatch_start tool=mcp__vox__say toolUseId=toolu_B permissionDecisionMs=2\n";

  it("holds when the guard started with the session and passed every dispatched call", () => {
    expect(vetGuardCoverage(debug, [started, passed("toolu_A"), passed("toolu_B")], "s1")).toEqual([
      "port guard: loaded at session start, passed all 2 dispatched tool calls, refused 0",
    ]);
  });

  it("fails when a dispatched call never passed the guard", () => {
    expect(() => vetGuardCoverage(debug, [started, passed("toolu_A")], "s1")).toThrow(/mcp__vox__say toolu_B ran without passing the guard/);
  });

  it("fails when the guard never ran at session start", () => {
    expect(() => vetGuardCoverage(debug, [passed("toolu_A"), passed("toolu_B")], "s1")).toThrow(/did not load/);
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

  // Bug: after the trust dialog Claude Code read the plugins again, and the one scratch copy,
  // logged twice, was taken for two enabled copies.
  it("counts a copy read twice, as after the trust dialog, once", () => {
    expect(vetPluginCopies(`${enabledOurs}\n${disabledInstalled}\n${enabledOurs}\n${disabledInstalled}\n`, ours)).toEqual([
      `debug log: vox enabled only at ${ours}/hooks/hooks.json`,
      "debug log: vox disabled at /Users/x/agentvox/agent-plugins/vox/hooks/hooks.json",
    ]);
  });

  it("refuses an installed copy enabled on a later read", () => {
    const installedOn = "[DEBUG] Read hooks.json for plugin vox (enabled=true): /Users/x/agentvox/agent-plugins/vox/hooks/hooks.json";
    expect(() => vetPluginCopies(`${enabledOurs}\n${disabledInstalled}\n${installedOn}\n`, ours)).toThrow(/expected only the scratch copy/);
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

  it("finds the trust dialog's selection on Yes, or not", () => {
    expect(trustSelectionIsYes(" ❯ 1. Yes, I trust this folder\n   2. No, exit")).toBe(true);
    expect(trustSelectionIsYes(" ❯ No, exit\n   Yes, I trust this folder")).toBe(false);
  });

  it("reports neither while the session is still starting", () => {
    expect(classifyStartScreen(" ▐▛███▛█   Claude Code v2.1.322\n")).toBeNull();
  });
});

describe("the report", () => {
  // Bug: the scratch terminal's tail, quoted in the report, showed the request envelope's reply
  // token, and reports are pasted into PR bodies.
  it("masks every reply token in the terminal tail and the notes, in both renderings", () => {
    const result: ScenarioResult = {
      name: "s",
      summary: "",
      tier: "A",
      ok: true,
      durationMs: 1,
      checks: [],
      error: null,
      notes: ["said with vrt_noteToken123"],
      events: [],
      screenTail: "  Reply token for this call: vrt_hcfAbC-12_x",
      audio: null,
    };
    const { markdown, json } = renderReport({ tier: "A", checkout: "/co", results: [result] });
    for (const text of [markdown, json]) {
      expect(text).not.toMatch(/vrt_[A-Za-z0-9]/);
      expect(text).toContain("Reply token for this call: vrt_…");
    }
  });
});

describe("where the person ran the loop from", () => {
  // Bug: `pnpm e2e:call --checkout scratch/pr55` from the repository root resolved the path
  // against packages/server, where pnpm runs the script, and refused it as "not built".
  it("is pnpm's INIT_CWD, so a relative --checkout means what the person typed", () => {
    expect(resolve(invocationDir({ INIT_CWD: "/repo" }, "/repo/packages/server"), "scratch/pr55")).toBe("/repo/scratch/pr55");
  });

  it("is the process's own directory when not run through pnpm", () => {
    expect(invocationDir({}, "/somewhere")).toBe("/somewhere");
    expect(invocationDir({ INIT_CWD: "" }, "/somewhere")).toBe("/somewhere");
  });
});

describe("the report's audio detail", () => {
  it("shows the leading packet sizes and where the first voiced packets fell", () => {
    const result: ScenarioResult = {
      name: "s",
      summary: "",
      tier: "A",
      ok: false,
      durationMs: 1,
      checks: [],
      error: null,
      notes: [],
      events: [],
      screenTail: "",
      audio: { packets: 3, bytes: 90, voiced: 1, firstPacketMs: 8000, firstVoicedMs: 8020, leadingSizes: [3, 80, 7], voicedAt: [{ index: 1, ms: 8020, bytes: 80 }] },
    };
    const { markdown } = renderReport({ tier: "A", checkout: "/co", results: [result] });
    expect(markdown).toContain("- leading packet sizes (bytes): 3 80 7");
    expect(markdown).toContain("- first voiced packets: #1 at 8020 ms (80 B)");
  });
});
