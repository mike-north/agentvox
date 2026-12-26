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
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LIVE_BRIDGE_PORT, startBridge } from "../../e2e/harness/bridge.js";
import { callMs, renderReport, scenarioOutcome, type ScenarioResult } from "../../e2e/harness/report.js";
import type { GuardRecord, KernelOutcome } from "../../e2e/harness/port-guard.js";
import {
  awaitGuardHookLine,
  awaitShellSnapshot,
  proveAfterRun,
  classifyStartScreen,
  copyPluginForPort,
  KNOWN_DEFAULTS,
  livePortMentions,
  SANDBOX_CANARY_PORT,
  SANDBOX_WRAPPER,
  scratchCommand,
  scratchMcpConfig,
  scratchSettings,
  writeVoxWrapper,
  trustSelectionIsYes,
  vetGuardCoverage,
  vetKernelRule,
  vetPluginCopies,
  type AfterRunSources,
} from "../../e2e/harness/scratch-session.js";
import { freePort, invocationDir, portAnswers, scratchCommitArgs } from "../../e2e/harness/system.js";

import type { LoggedEvent } from "../../src/observability/events.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

describe("scratch commit author", () => {
  it("passes the requested identity as the commit author", () => {
    const args = scratchCommitArgs("Example User <example@example.invalid>");
    expect(args[args.indexOf("--author") + 1]).toBe("Example User <example@example.invalid>");
  });
});

afterAll(removeScratchDirs);

const CHECKOUT = resolve(import.meta.dirname, "../../../..");
const TEST_PORT = 47_123;

/** A minimal plugin tree holding the two places the real plugin names its bridge port. */
function fakePluginCheckout(hook: string, surface: string): string {
  const root = scratchDir("agentvox-e2e-plugin-");
  mkdirSync(join(root, "agent-plugins/agentvox/scripts"), { recursive: true });
  mkdirSync(join(root, "agent-plugins/agentvox/hooks"), { recursive: true });
  writeFileSync(join(root, "agent-plugins/agentvox/scripts/bridge-hook.sh"), `${hook.trimEnd()}\nBRIDGE_HOME="\${HOME:-}"\nSOCKET="\${BRIDGE_HOME}/.agentvox/run/7331.sock"\n`);
  writeFileSync(join(root, "agent-plugins/agentvox/hooks/surface.ts"), surface);
  writeFileSync(join(root, "agent-plugins/agentvox/hooks/register.tsx"), 'const home = await $.env.get("HOME");\n  if (home === undefined || home === "") throw new Error("HOME is unavailable");\n  const socketPath = `${home}/.agentvox/run/${String(BRIDGE_PORT)}.sock`;\n');
  writeFileSync(join(root, "agent-plugins/agentvox/scripts/start-bridge.sh"), 'BRIDGE_HOME="${HOME}"\nSOCKET="${BRIDGE_HOME}/.agentvox/run/${PORT}.sock"\n');
  return root;
}

const HOOK_LINE = 'ORIGIN="http://127.0.0.1:7331"';
const SURFACE_LINE = "export const BRIDGE_PORT = 7331;";

describe("the scratch plugin copy", () => {
  it("patches this checkout's real plugin to the run's port and leaves no 7331 in either file", () => {
    const dest = join(scratchDir("agentvox-e2e-copy-"), "plugin-vox");
    copyPluginForPort(CHECKOUT, dest, TEST_PORT, "/tmp/run-home");
    const hook = readFileSync(join(dest, "scripts/bridge-hook.sh"), "utf8");
    const surface = readFileSync(join(dest, "hooks/surface.ts"), "utf8");
    expect(hook).toContain(`ORIGIN="http://127.0.0.1:${String(TEST_PORT)}"`);
    expect(surface).toContain(`export const BRIDGE_PORT = ${String(TEST_PORT)};`);
    expect(hook).not.toContain("7331");
    expect(surface).not.toContain("7331");
    const start = readFileSync(join(dest, "scripts/start-bridge.sh"), "utf8");
    for (const text of [hook, start]) {
      expect(text).toContain("BRIDGE_HOME='/tmp/run-home'\n");
      expect(text).not.toMatch(/\$\{?HOME/);
    }
    // The band's check of the socket directory and its requests both use the run's home.
    const band = readFileSync(join(dest, "hooks/register.tsx"), "utf8");
    expect(band).toContain('const home = "/tmp/run-home";');
    expect(band).toContain('const socketPath = "/tmp/run-home/.agentvox/run"');
  });

  it("refuses a plugin whose port constant moved, rather than copying it unpatched", () => {
    const root = fakePluginCheckout(HOOK_LINE, "export const BRIDGE_PORT: number = 7331;\n");
    const dest = join(root, "copy");
    expect(() => {
      copyPluginForPort(root, dest, TEST_PORT, "/tmp/run-home");
    }).toThrow(/expected "export const BRIDGE_PORT = 7331;" once in hooks\/surface\.ts, found 0/);
  });

  it("refuses a plugin that names the port twice in one patched file", () => {
    const root = fakePluginCheckout(`${HOOK_LINE}\n${HOOK_LINE}\n`, SURFACE_LINE);
    expect(() => {
      copyPluginForPort(root, join(root, "copy"), TEST_PORT, "/tmp/run-home");
    }).toThrow(/found 2/);
  });

  it("refuses a patched file that still names 7331 elsewhere", () => {
    const root = fakePluginCheckout(`${HOOK_LINE}\nFALLBACK=7331\n`, SURFACE_LINE);
    expect(() => {
      copyPluginForPort(root, join(root, "copy"), TEST_PORT, "/tmp/run-home");
    }).toThrow(/still names 7331 on 1 line: scripts\/bridge-hook\.sh:2: FALLBACK=7331\./);
  });

  // Review finding: only the two patched files were checked, so a new script hard-coding the
  // live port would have been copied unpatched and passed the isolation proof.
  it("refuses a runtime file outside the two patched ones that names 7331", () => {
    const root = fakePluginCheckout(HOOK_LINE, SURFACE_LINE);
    writeFileSync(join(root, "agent-plugins/agentvox/scripts/new-helper.sh"), 'curl -s "http://127.0.0.1:7331/api/health"\n');
    expect(() => {
      copyPluginForPort(root, join(root, "copy"), TEST_PORT, "/tmp/run-home");
    }).toThrow(/scripts\/new-helper\.sh:1: curl/);
  });

  it("refuses a runtime file that could address the user's socket directory", () => {
    const root = fakePluginCheckout(HOOK_LINE, SURFACE_LINE);
    writeFileSync(join(root, "agent-plugins/agentvox/scripts/new-helper.sh"), 'curl --unix-socket "${HOME}/.agentvox/run/other.sock" http://127.0.0.1/\n');
    expect(() => { copyPluginForPort(root, join(root, "copy"), TEST_PORT, "/tmp/run-home"); }).toThrow(/real-home socket/);
  });

  it("refuses a literal socket directory outside the run's home", () => {
    const root = fakePluginCheckout(HOOK_LINE, SURFACE_LINE);
    writeFileSync(join(root, "agent-plugins/agentvox/scripts/new-helper.sh"), 'curl --unix-socket "/Users/example/.agentvox/run/other.sock" http://127.0.0.1/\n');
    expect(() => { copyPluginForPort(root, join(root, "copy"), TEST_PORT, "/tmp/run-home"); }).toThrow(/real-home socket/);
  });

  it("refuses an outside socket even when the same line also names the run's socket", () => {
    const root = fakePluginCheckout(HOOK_LINE, SURFACE_LINE);
    writeFileSync(join(root, "agent-plugins/agentvox/scripts/new-helper.sh"), 'echo "/tmp/run-home/.agentvox/run" "/Users/example/.agentvox/run"\n');
    expect(() => { copyPluginForPort(root, join(root, "copy"), TEST_PORT, "/tmp/run-home"); }).toThrow(/real-home socket/);
  });

  it("runs the checkout's vox with the run's home, preserving arguments", () => {
    const root = scratchDir("vox-wrapper-");
    const checkout = join(root, "checkout");
    mkdirSync(join(checkout, "packages/server/bin"), { recursive: true });
    writeFileSync(join(checkout, "packages/server/bin/vox"), '#!/bin/sh\nprintf "%s\\n" "$HOME" "$@"\n', { mode: 0o700 });
    const wrapper = writeVoxWrapper(root, checkout, "/tmp/run home");
    const output = execFileSync(wrapper, ["say", "two words"], { encoding: "utf8", env: { HOME: "/tmp/other", PATH: "/usr/bin:/bin" } });
    expect(output).toBe("/tmp/run home\nsay\ntwo words\n");
  });

  // The refusal must let the next plugin change be a quick update: it names the file, line
  // number and text of each new mention, and says where to list a harmless one.
  it("names each new mention by file, line and text, and says how to fix it", () => {
    const root = fakePluginCheckout(HOOK_LINE, SURFACE_LINE);
    writeFileSync(
      join(root, "agent-plugins/agentvox/scripts/start-bridge.sh"),
      `#!/bin/bash\n# comment 7331\nPORT=$(bridge_port "\${VOX_PORT-7331}") || exit 2\n  echo "vox: VOX_PORT is now invalid; unset it to use 7331." >&2\n`,
    );
    appendFileSync(join(root, "agent-plugins/agentvox/scripts/start-bridge.sh"), 'BRIDGE_HOME="${HOME}"\nSOCKET="${BRIDGE_HOME}/.agentvox/run/${PORT}.sock"\n');
    writeFileSync(join(root, "agent-plugins/agentvox/scripts/token.sh"), `echo "7331 vrt_SecretTok-1_x ${"x".repeat(300)}"\n`);
    let message = "";
    try {
      copyPluginForPort(root, join(root, "copy"), TEST_PORT, "/tmp/run-home");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("plugin copy: still names 7331 on 2 lines: ");
    expect(message).toContain('scripts/start-bridge.sh:4: echo "vox: VOX_PORT is now invalid; unset it to use 7331." >&2');
    expect(message).toContain('scripts/token.sh:1: echo "7331 vrt_… xxx');
    expect(message).not.toMatch(/vrt_[A-Za-z0-9]/);
    expect(message).not.toContain("x".repeat(250));
    expect(message).toContain("add the line exactly, with why, to KNOWN_DEFAULTS in packages/server/e2e/harness/scratch-session.ts");
  });

  it("allows 7331 in comments, release notes, tests and the known VOX_PORT default", () => {
    const root = fakePluginCheckout(`# reaches 7331 by default\n${HOOK_LINE}\n`, `// the band polls 7331\n${SURFACE_LINE}`);
    writeFileSync(join(root, "agent-plugins/agentvox/CHANGELOG.md"), "- moved to 7331\n");
    writeFileSync(join(root, "agent-plugins/agentvox/hooks/surface.test.ts"), 'const BRIDGE = "http://127.0.0.1:7331";\n');
    writeFileSync(
      join(root, "agent-plugins/agentvox/scripts/start-bridge.sh"),
      '    echo "vox: VOX_PORT is empty. Use a whole number from 1 to 65535, or unset it to use 7331." >&2\nPORT=$(bridge_port "${VOX_PORT-7331}") || exit 2\n',
    );
    appendFileSync(join(root, "agent-plugins/agentvox/scripts/start-bridge.sh"), 'BRIDGE_HOME="${HOME}"\nSOCKET="${BRIDGE_HOME}/.agentvox/run/${PORT}.sock"\n');
    expect(() => {
      copyPluginForPort(root, join(root, "copy"), TEST_PORT, "/tmp/run-home");
    }).not.toThrow();
  });

  it("names the offending lines of a file, with their numbers, and skips comment lines", () => {
    expect(livePortMentions("x.ts", "// 7331\n * 7331\nconst p = 7331;\n", 7331)).toEqual([{ line: 3, text: "const p = 7331;" }]);
    const known = 'PORT=$(bridge_port "${VOX_PORT-7331}") || exit 2\n';
    expect(livePortMentions("scripts/start-bridge.sh", known, 7331)).toEqual([]);
    // A known line is known in its own file only, and a changed line is no longer known.
    expect(livePortMentions("scripts/other.sh", known, 7331)).toHaveLength(1);
    expect(livePortMentions("scripts/start-bridge.sh", "echo 7331\n", 7331)).toEqual([{ line: 1, text: "echo 7331" }]);
  });

  it("matches the port as a whole number, including common address forms", () => {
    const lines = ["57331", "73310", "17331", "7331", ":7331", '"7331"', "localhost:7331", "port=7331"];
    expect(livePortMentions("x", lines.join("\n"), 7331).map((m) => m.text)).toEqual(lines.slice(3));
  });

  // Bug: #51 rewrote start-bridge.sh's port handling, and the list still held the two old lines, so
  // every run against main stopped at the plugin copy. The list must match main's plugin exactly.
  it("lists exactly the lines of this checkout's real plugin that name 7331 harmlessly, and no stale ones", () => {
    const real = readFileSync(join(CHECKOUT, "agent-plugins/agentvox/scripts/start-bridge.sh"), "utf8");
    const naming = real.split("\n").map((l) => l.trim()).filter((l) => l.includes("7331") && !l.startsWith("#"));
    expect(naming).toHaveLength(4);
    expect(livePortMentions("scripts/start-bridge.sh", real, 7331)).toEqual([]);
    for (const d of KNOWN_DEFAULTS) expect({ line: d.line, inPlugin: readFileSync(join(CHECKOUT, "agent-plugins/agentvox", d.file), "utf8").split("\n").some((l) => l.trim() === d.line) }).toEqual({ line: d.line, inPlugin: true });
  });
});

describe("the scratch session's own settings", () => {
  const settings = scratchSettings({ guardCommand: "'/node' '/guard.ts' '/run/guard.json'", allow: ["Bash(git status:*)", "mcp__vox__say"] });

  it("turn the installed vox plugin off and allow only what the scenario names", () => {
    expect(settings["enabledPlugins"]).toEqual({ "agentvox@agentvox": false, "vox@agentvox": false });
    expect(settings["permissions"]).toMatchObject({ allow: ["Bash(git status:*)", "mcp__vox__say"] });
  });

  // Bug: Claude called the shell sessions' listen tool, and the prompt it raised held a re-offer for a minute.
  it("deny the listen tool outright, so calling it never raises a permission prompt", () => {
    expect(settings["permissions"]).toMatchObject({ deny: ["mcp__vox__listen"] });
  });

  it("run the port guard at session start and before every tool call", () => {
    const guard = [{ type: "command", command: "'/node' '/guard.ts' '/run/guard.json'", timeout: 30 }];
    expect(settings["hooks"]).toEqual({ SessionStart: [{ hooks: guard }], PreToolUse: [{ matcher: "*", hooks: guard }] });
  });

  it("hold only the say tool at a gate, after the guard, when the scenario asks for the hold", () => {
    const held = scratchSettings({ guardCommand: "g", allow: [], sayGateCommand: "gate" });
    const guard = [{ type: "command", command: "g", timeout: 30 }];
    expect(held["hooks"]).toMatchObject({
      PreToolUse: [{ matcher: "*", hooks: guard }, { matcher: "mcp__vox__say", hooks: [{ type: "command", command: "gate", timeout: 120 }] }],
    });
  });

  // Bug: with auto memory on, the session's model wrote memory files into the user's config.
  it("turn auto memory off", () => {
    expect(settings["autoMemoryEnabled"]).toBe(false);
  });

  it("hold nothing else", () => {
    expect(Object.keys(settings).sort()).toEqual(["autoMemoryEnabled", "enabledPlugins", "hooks", "permissions"]);
  });
});

describe("scratch MCP tool visibility", () => {
  it("loads schemas upfront only when the scenario forbids CLI fallback", () => {
    const command = scratchCommand({ say: "mcp", port: TEST_PORT, extraPorts: [], extraSocketDirs: [], claudeArgs: [], guardHome: "/tmp/synthetic-home" });
    expect(command).toContain("ENABLE_TOOL_SEARCH=false");
    expect(command.indexOf("ENABLE_TOOL_SEARCH=false")).toBeLessThan(command.indexOf("claude"));
  });

  it("leaves the tool-search default and any caller setting unchanged when CLI fallback is allowed", () => {
    const command = scratchCommand({ say: "cli", port: TEST_PORT, extraPorts: [], extraSocketDirs: [], claudeArgs: [], guardHome: "/tmp/synthetic-home" });
    expect(command.some((arg) => arg.startsWith("ENABLE_TOOL_SEARCH="))).toBe(false);
    expect(command).not.toContain("ENABLE_TOOL_SEARCH");
  });
});

describe("the scratch session's MCP servers", () => {
  // Bug: vox mcp runs `node` from its PATH, and the session's PATH (hc's daemon's) had none, so
  // the server closed at start and the say tool never appeared.
  it("are the checkout's vox mcp on the run's port, with node on its PATH, when the run checks the say tool", () => {
    expect(scratchMcpConfig("/co", TEST_PORT, "mcp", "/node/bin", "/tmp/run-home")).toEqual({
      mcpServers: { vox: { command: "/co/packages/server/bin/vox", args: ["mcp"], env: { HOME: "/tmp/run-home", VOX_PORT: String(TEST_PORT), PATH: "/node/bin:/usr/bin:/bin" } } },
    });
  });

  it("are none when the run checks vox say on the command line", () => {
    expect(scratchMcpConfig("/co", TEST_PORT, "cli", "/node/bin", "/tmp/run-home")).toEqual({ mcpServers: {} });
  });
});

describe("the guard's coverage of a session", () => {
  const started: GuardRecord = { event: "SessionStart", sessionId: "s1", envFile: "/e", voxPort: "1", kernel: [] };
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

  // A blocked attempt must be visible in the report, not only counted.
  it("lists each refused call with its tool, its masked input and the reason", () => {
    const refused = (tool: string, input: string, reason: string): GuardRecord => ({ event: "PreToolUse", sessionId: "s1", toolUseId: null, tool, input, allow: false, reason });
    const log = [started, passed("toolu_A"), passed("toolu_B"), refused("Bash", "VOX_PORT=47200 vox say probe", "port guard: may not name port 47200"), refused("Write", '{"content":"unset X"}', "port guard: unset is off")];
    expect(vetGuardCoverage(debug, log, "s1")).toEqual([
      'port guard: loaded at session start, passed all 2 dispatched tool calls, refused 2: Bash `VOX_PORT=47200 vox say probe`: port guard: may not name port 47200 | Write `{"content":"unset X"}`: port guard: unset is off',
    ]);
  });
});

describe("the kernel rule around the scratch session", () => {
  const start = (kernel: { port: number; outcome: KernelOutcome }[]): Extract<GuardRecord, { event: "SessionStart" }> => ({ event: "SessionStart", sessionId: "s1", envFile: "/e", voxPort: "1", kernel });

  it("holds when every port the guard tried from inside the session was denied by the kernel", () => {
    expect(vetKernelRule(start([{ port: 9, outcome: "denied" }, { port: 47_200, outcome: "denied" }]))).toBe("kernel rule: from inside the session, ports 9, 47200 were denied by the kernel");
  });

  it("fails when a port was merely closed or answered, since then no rule stood in the way", () => {
    expect(() => vetKernelRule(start([{ port: 9, outcome: "refused" }, { port: 47_200, outcome: "denied" }]))).toThrow(/not under the kernel rule: port 9 refused/);
    expect(() => vetKernelRule(start([{ port: 9, outcome: "denied" }, { port: 47_200, outcome: "connected" }]))).toThrow(/port 47200 connected/);
  });

  it("fails when the guard tried no port at all", () => {
    expect(() => vetKernelRule(start([]))).toThrow(/nothing proves the kernel rule/);
  });

  it("starts claude under the repository's wrapper, with the probe port denied and the wrapper's escape hatches unset", () => {
    const argv = scratchCommand({ say: "mcp", port: 47_123, extraPorts: [47_200], extraSocketDirs: ["/tmp/h/probe"], claudeArgs: ["--session-id", "s1"], guardHome: "/Users/example" });
    const wrapperAt = argv.indexOf(SANDBOX_WRAPPER);
    expect(SANDBOX_WRAPPER).toBe(join(CHECKOUT, "scripts/test-sandboxed.sh"));
    expect(argv.slice(wrapperAt - 1)).toEqual(["/bin/bash", SANDBOX_WRAPPER, "claude", "--session-id", "s1"]);
    const envArgs = argv.slice(argv.indexOf("env") + 1, wrapperAt - 1);
    expect(envArgs).toEqual([
      "-u",
      "VOX_TEST_NO_SANDBOX",
      "-u",
      "VOX_TEST_SANDBOXED",
      "VOX_TEST_GUARD_EXTRA_PORTS=47200",
      // An agent session: the rule also denies the launchers that start commands outside it, and the sockets.
      "VOX_TEST_GUARD_AGENT_SESSION=1",
      "VOX_TEST_GUARD_EXTRA_SOCKET_DIRS=/tmp/h/probe",
      "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1",
      "ENABLE_TOOL_SEARCH=false",
      "VOX_PORT=47123",
      "HOME=/Users/example",
    ]);
  });

  it("sets the bridge home only after the kernel guard has protected the user's socket directory", () => {
    const argv = scratchCommand({
      say: "mcp", port: 47_123, extraPorts: [], extraSocketDirs: [], claudeArgs: ["--session-id", "s1"],
      guardHome: "/Users/example",
    });
    const wrapper = argv.indexOf(SANDBOX_WRAPPER);
    const home = argv.indexOf("HOME=/tmp/bridge-home");
    expect(argv.indexOf("HOME=/Users/example")).toBeGreaterThan(-1);
    expect(argv.indexOf("HOME=/Users/example")).toBeLessThan(wrapper);
    expect(home).toBe(-1);
  });

  it.skipIf(process.platform !== "darwin")("is the wrapper's rule: it denies 7331, the canary and the probe port", () => {
    const profile = execFileSync("/bin/bash", [SANDBOX_WRAPPER, "--print-profile"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", VOX_TEST_GUARD_EXTRA_PORTS: "47200" } });
    for (const port of [7331, SANDBOX_CANARY_PORT, 47_200]) expect(profile).toContain(`(deny network-outbound (remote ip "localhost:${String(port)}"))`);
  });

  // Bug: `hc run` from the session started its program through Herdr's daemon,
  // outside the rule, and reached the stand-in port.
  it.skipIf(process.platform !== "darwin")("is the wrapper's agent-session rule: it denies hc, open and osascript, Herdr's socket and the bridge sockets", () => {
    const home = realpathSync(scratchDir("vox-agent-home-"));
    const env = { PATH: "/usr/bin:/bin", HOME: home, VOX_TEST_GUARD_AGENT_SESSION: "1", VOX_TEST_GUARD_EXTRA_SOCKET_DIRS: "/tmp/h/probe" };
    const profile = execFileSync("/bin/bash", [SANDBOX_WRAPPER, "--print-profile"], { encoding: "utf8", env });
    for (const program of [`${home}/.local/bin/hc`, "/usr/bin/open", "/usr/bin/osascript"]) expect(profile).toContain(`(deny process-exec (literal "${program}"))`);
    for (const dir of [`${home}/.local/state/herdr-core`, `${home}/.agentvox/run`, "/tmp/h/probe"]) {
      expect(profile).toContain(`(deny network-outbound (remote unix-socket (subpath "${dir}")))`);
    }
  });
});

describe("the debug-log isolation check", () => {
  const ours = "/tmp/run/plugin-vox";
  const enabledOurs = `[DEBUG] Read hooks.json for plugin agentvox (enabled=true): ${ours}/hooks/hooks.json`;
  const disabledInstalled =
    "[DEBUG] Read hooks.json for plugin agentvox (enabled=false; will NOT register, plugin is disabled): /Users/x/agentvox/agent-plugins/agentvox/hooks/hooks.json";

  it("accepts only the scratch copy enabled, and reports the installed copy as disabled", () => {
    expect(vetPluginCopies(`${enabledOurs}\n${disabledInstalled}\n`, ours)).toEqual([
      `debug log: agentvox enabled only at ${ours}/hooks/hooks.json`,
      "debug log: agentvox disabled at /Users/x/agentvox/agent-plugins/agentvox/hooks/hooks.json",
    ]);
  });

  it("refuses a run where the installed plugin is enabled too", () => {
    const installedOn = "[DEBUG] Read hooks.json for plugin agentvox (enabled=true): /Users/x/.claude/plugins/cache/agentvox/vox/0.4.0/hooks/hooks.json";
    expect(() => vetPluginCopies(`${enabledOurs}\n${installedOn}\n`, ours)).toThrow(/expected only the scratch copy/);
  });

  it("refuses an enabled copy of the former plugin alongside the scratch plugin", () => {
    const legacy = "[DEBUG] Read hooks.json for plugin vox (enabled=true): /tmp/legacy/hooks/hooks.json";
    expect(() => vetPluginCopies(`${enabledOurs}\n${legacy}`, ours)).toThrow(/expected only the scratch copy/);
  });

  it("refuses a run where only the installed plugin is enabled", () => {
    const installedOn = "[DEBUG] Read hooks.json for plugin agentvox (enabled=true): /Users/x/agentvox/agent-plugins/agentvox/hooks/hooks.json";
    expect(() => vetPluginCopies(installedOn, ours)).toThrow(/expected only the scratch copy/);
  });

  it("refuses a log that never read an agentvox plugin", () => {
    expect(() => vetPluginCopies("[DEBUG] nothing here\n", ours)).toThrow(/expected only the scratch copy/);
  });

  // Bug: after the trust dialog Claude Code read the plugins again, and the one scratch copy,
  // logged twice, was taken for two enabled copies.
  it("counts a copy read twice, as after the trust dialog, once", () => {
    expect(vetPluginCopies(`${enabledOurs}\n${disabledInstalled}\n${enabledOurs}\n${disabledInstalled}\n`, ours)).toEqual([
      `debug log: agentvox enabled only at ${ours}/hooks/hooks.json`,
      "debug log: agentvox disabled at /Users/x/agentvox/agent-plugins/agentvox/hooks/hooks.json",
    ]);
  });

  it("refuses an installed copy enabled on a later read", () => {
    const installedOn = "[DEBUG] Read hooks.json for plugin agentvox (enabled=true): /Users/x/agentvox/agent-plugins/agentvox/hooks/hooks.json";
    expect(() => vetPluginCopies(`${enabledOurs}\n${disabledInstalled}\n${installedOn}\n`, ours)).toThrow(/expected only the scratch copy/);
  });

  it("does not take a sibling directory sharing the copy's prefix for the copy", () => {
    const sibling = `[DEBUG] Read hooks.json for plugin agentvox (enabled=true): ${ours}-other/hooks/hooks.json`;
    expect(() => vetPluginCopies(sibling, ours)).toThrow(/expected only the scratch copy/);
  });
});

describe("the launcher's ports", () => {
  it("never composes a bridge on the live bridge's port", async () => {
    await expect(startBridge({ checkout: CHECKOUT, port: LIVE_BRIDGE_PORT, eventsDir: tmpdir(), home: tmpdir(), liveSessionDeps: null })).rejects.toThrow(/refusing port 7331/);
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

  // Bug: only the first call was counted, so a scenario's second call cost nothing in Tier B's budget.
  it("adds up every call a scenario placed, each counted to its first end", () => {
    const events = [
      event("voice.started", "2026-11-10T10:00:00.000Z"),
      event("voice.ended", "2026-11-10T10:00:20.000Z"),
      event("voice.closed", "2026-11-10T10:00:21.000Z"),
      event("voice.started", "2026-11-10T10:00:30.000Z"),
      event("voice.closed", "2026-11-10T10:01:00.000Z"),
    ];
    expect(callMs(events)).toBe(50_000);
  });
});

describe("a scenario's outcome", () => {
  const pass = { name: "judged", ok: true, evidence: "" };
  const fail = { name: "judged", ok: false, evidence: "" };
  const none = (noVerdict: "not applicable" | "not exercised" | "confounded") => ({ name: "unjudged", ok: false, evidence: "", noVerdict });

  it("passes only when every check that judged the run passed", () => {
    expect(scenarioOutcome(null, [pass, none("not applicable")])).toBe("PASS");
  });

  it("is never a pass when the behavior was not exercised or was confounded", () => {
    expect(scenarioOutcome(null, [pass, none("not exercised")])).toBe("NOT EXERCISED");
    expect(scenarioOutcome(null, [pass, none("confounded"), none("not exercised")])).toBe("CONFOUNDED");
  });

  it("fails on a failed check, an error, or nothing judged, whatever else is unjudged", () => {
    expect(scenarioOutcome(null, [fail, none("not exercised")])).toBe("FAIL");
    expect(scenarioOutcome("stopped", [pass])).toBe("FAIL");
    expect(scenarioOutcome(null, [none("not applicable")])).toBe("FAIL");
    expect(scenarioOutcome(null, [])).toBe("FAIL");
  });

  it("is shown in the report, with each unjudged check marked by why", () => {
    const checks = [pass, none("not exercised"), none("not applicable")];
    const outcome = scenarioOutcome(null, checks);
    const { markdown } = renderReport({
      tier: "B",
      checkout: "/co",
      results: [{ name: "s", summary: "", tier: "B", outcome, ok: false, durationMs: 1, checks, error: null, capEnd: null, notes: [], events: [], screenTail: "", audio: null }],
    });
    expect(markdown).toContain("## s  NOT EXERCISED");
    expect(markdown).not.toContain("PASS");
    expect(markdown).toContain("- [not exercised] unjudged");
    expect(markdown).toContain("- [n/a] unjudged");
    expect(markdown).toContain("**0 of 1 scenarios passed.**");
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
      outcome: "PASS",
      ok: true,
      durationMs: 1,
      checks: [],
      error: null,
      capEnd: null,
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

  // Bug: a run that timed out waiting on the screen threw with the screen's last 3000 characters,
  // the call-start row and its token included, and `error` and check evidence were not masked.
  it("masks a reply token in every field, the error and check evidence included, in both renderings", () => {
    const token = (field: string): string => `vrt_${field}Tok-1_x`;
    const result: ScenarioResult = {
      name: `s ${token("name")}`,
      summary: token("summary"),
      tier: "A",
      outcome: "FAIL",
      ok: false,
      durationMs: 1,
      checks: [
        { name: token("checkName"), ok: false, evidence: `refused: Bash \`vox say --reply-token ${token("evidence")} "hi"\`` },
        { name: "second", ok: true, evidence: token("evidence2") },
      ],
      error: `scratch session: timed out waiting for the tagged request\n--- screen ---\nReply token for this call: ${token("error")}`,
      capEnd: null,
      notes: [token("note")],
      events: [{ v: 1, ts: "2026-11-10T10:00:00.000Z", seq: 0, run: "r", level: "info", src: "voice", kind: "request.said", msg: token("event"), data: {} } as unknown as LoggedEvent],
      screenTail: token("screen"),
      audio: null,
    };
    const { markdown, json } = renderReport({ tier: "A", checkout: `/co/${token("checkout")}`, results: [result] });
    for (const text of [markdown, json]) {
      expect(text).not.toMatch(/vrt_[A-Za-z0-9_-]/);
      expect(text).toContain("Reply token for this call: vrt_…");
      expect(text).toContain("refused: Bash `vox say --reply-token vrt_… ");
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
      outcome: "FAIL",
      ok: false,
      durationMs: 1,
      checks: [],
      error: null,
      capEnd: null,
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

describe("awaiting the guard's SessionStart hook in the debug log", () => {
  const GUARD = "/checkout/e2e/harness/port-guard.ts";
  const HOOK = `2026-11-10T00:00:00.000Z [DEBUG] Hooks: SessionStart:startup [node ${GUARD} /run/guard.json] finished with status 0 (104ms)`;

  // Regression: proveBeforeCall read the log once after the guard's own record existed, but Claude
  // Code logs the hook as finished later, so what-branch-mcp failed at random ("shows no
  // SessionStart hook running the guard") and passed on a rerun.
  it("passes when the hook line lands after the first read", async () => {
    const log = join(scratchDir("agentvox-e2e-debuglog-"), "claude-debug.log");
    writeFileSync(log, "[DEBUG] Read hooks.json for plugin vox\n");
    setTimeout(() => {
      appendFileSync(log, `${HOOK}\n`);
    }, 300);
    await expect(awaitGuardHookLine(() => readFileSync(log, "utf8"), GUARD, 5000, { pollMs: 20 })).resolves.toBe(HOOK);
  });

  it("fails by the deadline, naming it, when the line never arrives", async () => {
    const started = Date.now();
    await expect(awaitGuardHookLine(() => "[DEBUG] nothing here\n", GUARD, 400, { pollMs: 20, stageBudgetMs: 20_000 })).rejects.toThrow(/within the 400 ms left of the 20000 ms pre-call budget/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(390);
  });

  it("ignores a SessionStart hook that runs some other program", async () => {
    const other = "2026-11-10T00:00:00.000Z [DEBUG] Hooks: SessionStart:startup [bash other.sh] finished with status 0 (9ms)";
    await expect(awaitGuardHookLine(() => other, GUARD, 200, { pollMs: 20 })).rejects.toThrow(/no finished SessionStart hook/);
  });

  // A SessionStart line for the guard that has not yet finished is not proof that the hook ran.
  it("does not accept a guard SessionStart line that has not finished", async () => {
    const started = `2026-11-10T00:00:00.000Z [DEBUG] Hooks: SessionStart:startup [node ${GUARD} /run/guard.json]`;
    await expect(awaitGuardHookLine(() => started, GUARD, 200, { pollMs: 20 })).rejects.toThrow(/no finished SessionStart hook/);
  });

  it("keeps waiting while the log file does not exist yet", async () => {
    const log = join(scratchDir("agentvox-e2e-debuglog-"), "late.log");
    setTimeout(() => {
      writeFileSync(log, `${HOOK}\n`);
    }, 200);
    await expect(awaitGuardHookLine(() => readFileSync(log, "utf8"), GUARD, 5000, { pollMs: 20 })).resolves.toBe(HOOK);
  });
});

describe("awaiting the shell snapshot after a run", () => {
  const SNAPSHOT_LINE = "2026-11-10T00:00:00.000Z [DEBUG] Creating snapshot at: /run/shell-snapshots/snapshot-zsh-1.sh";
  const bash = (allow: boolean): GuardRecord => ({ event: "PreToolUse", sessionId: "s1", toolUseId: "toolu_B", tool: "Bash", input: "vox doctor", allow, reason: allow ? null : "refused" });
  const read: GuardRecord = { event: "PreToolUse", sessionId: "s1", toolUseId: "toolu_R", tool: "Read", input: "{}", allow: true, reason: null };

  // A Bash call whose snapshot line has not reached the lagging debug log yet was
  // treated as "no Bash call", so the snapshot vetting was skipped and the proof passed silently.
  it("still finds a snapshot line that arrives after the first read", async () => {
    const log = join(scratchDir("agentvox-e2e-snapshot-"), "claude-debug.log");
    writeFileSync(log, "[DEBUG] tool_dispatch_start tool=Bash toolUseId=toolu_B\n");
    setTimeout(() => {
      appendFileSync(log, `${SNAPSHOT_LINE}\n`);
    }, 300);
    await expect(awaitShellSnapshot(() => readFileSync(log, "utf8"), [bash(true)], 5000, 20)).resolves.toBe("/run/shell-snapshots/snapshot-zsh-1.sh");
  });

  it("fails by the deadline, naming it, when a Bash call never shows a snapshot line", async () => {
    const started = Date.now();
    await expect(awaitShellSnapshot(() => "[DEBUG] nothing\n", [bash(true)], 400, 20)).rejects.toThrow(/Creating snapshot at:.*within 400 ms/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(390);
  });

  it("needs no snapshot, and does not wait, when the guard allowed no Bash call", async () => {
    const started = Date.now();
    await expect(awaitShellSnapshot(() => "", [read, bash(false)], 5000, 20)).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("the post-run proof", () => {
  const SNAPSHOT_LINE = "[DEBUG] Creating snapshot at: /run/shell-snapshots/snapshot-zsh-1.sh";
  const call = (id: string, tool = "Bash", allow = true): GuardRecord => ({ event: "PreToolUse", sessionId: "s1", toolUseId: id, tool, input: "x", allow, reason: null });
  const started: GuardRecord = { event: "SessionStart", sessionId: "s1", envFile: "/env", voxPort: "1", kernel: [] };
  const dispatch = (id: string, tool = "Bash") => `[DEBUG] tool_dispatch_start tool=${tool} toolUseId=${id}`;

  function sources(over: Partial<AfterRunSources> & { debug: () => string; guard: GuardRecord[] }): AfterRunSources & { vetted: [string, string][] } {
    const vetted: [string, string][] = [];
    return {
      readDebugLog: over.debug,
      readGuardLog: () => over.guard,
      sessionId: "s1",
      envFile: over.envFile ?? (() => "/env"),
      vetSnapshotShell: (snapshot, envFile) => {
        vetted.push([snapshot, envFile]);
        return Promise.resolve("shell vetted");
      },
      timeoutMs: 200,
      vetted,
    };
  }

  it("vets the snapshot with the session's environment file when Bash ran", async () => {
    const src = sources({ debug: () => `${dispatch("toolu_B")}\n${SNAPSHOT_LINE}\n`, guard: [started, call("toolu_B")] });
    const evidence = await proveAfterRun(src);
    expect(src.vetted).toEqual([["/run/shell-snapshots/snapshot-zsh-1.sh", "/env"]]);
    expect(evidence).toContain("shell vetted");
  });

  it("fails when Bash ran but the session recorded no CLAUDE_ENV_FILE", async () => {
    const src = sources({ debug: () => `${SNAPSHOT_LINE}\n`, guard: [started, call("toolu_B")], envFile: () => null });
    await expect(proveAfterRun(src)).rejects.toThrow(/no CLAUDE_ENV_FILE/);
    expect(src.vetted).toEqual([]);
  });

  it("needs no shell vetting when no Bash call ran", async () => {
    const src = sources({ debug: () => `${dispatch("toolu_R", "Read")}\n`, guard: [started, call("toolu_R", "Read")] });
    const evidence = await proveAfterRun(src);
    expect(src.vetted).toEqual([]);
    expect(evidence.join("\n")).toMatch(/no shell snapshot is owed/);
  });

  // A dispatch line can reach the lagging debug log only while the snapshot is being awaited.
  it("checks guard coverage on the log read after the snapshot wait", async () => {
    let reads = 0;
    const debug = () => {
      reads += 1;
      return reads === 1 ? `${SNAPSHOT_LINE}\n` : `${SNAPSHOT_LINE}\n${dispatch("toolu_UNGUARDED", "Write")}\n`;
    };
    await expect(proveAfterRun(sources({ debug, guard: [started, call("toolu_B")] }))).rejects.toThrow(/Write toolu_UNGUARDED ran without passing the guard/);
  });

  it("fails when the debug log shows a snapshot but the guard log has no allowed Bash call", async () => {
    await expect(awaitShellSnapshot(() => `${SNAPSHOT_LINE}\n`, [started, call("toolu_B", "Bash", false)], 200, 20)).rejects.toThrow(/ran unguarded/);
  });
});
