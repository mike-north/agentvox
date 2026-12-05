/**
 * The call loop's port guard: the rules that keep a scratch session off the live bridge's port,
 * and the hook program as Claude Code runs it (payload on stdin, exit code 2 to block, the
 * session's Bash environment through `CLAUDE_ENV_FILE`).
 *
 * @see https://code.claude.com/docs/en/hooks
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { copyFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { describeToolInput, guardToolCall, probeKernel, readGuardLog, sessionEnvLines, type GuardConfig } from "../../e2e/harness/port-guard.js";
import { freePort } from "../../e2e/harness/system.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

const GUARD_PROGRAM = resolve(import.meta.dirname, "../../e2e/harness/port-guard.ts");
const RUN_PORT = 47_123;
const PROBE_PORT = 47_200;

function config(overrides: Partial<GuardConfig> = {}): GuardConfig {
  return {
    runPort: RUN_PORT,
    guardedPorts: [7331, PROBE_PORT],
    forbidVoxCli: false,
    voxBinDir: "/checkout/packages/server/bin",
    nodeDir: "/node/bin",
    log: "/dev/null",
    kernelProbePorts: [],
    writableDirs: ["/run/session"],
    ...overrides,
  };
}

const bash = (command: string): { command: string } => ({ command });

describe("the guard's rules", () => {
  // Bug: a scratch session that could not find `vox` ran `VOX_PORT=7331 bash bin/vox say …`, aimed
  // at the live bridge; only an unanswered permission prompt stopped it.
  it("refuses the command a scratch session once aimed at the live bridge", () => {
    const verdict = guardToolCall(config(), "Bash", bash('VOX_PORT=7331 bash bin/vox say "This checkout is on call-loop."'));
    expect(verdict).toEqual({ allow: false, reason: expect.stringContaining("may not name that port") as unknown });
  });

  // Bug: the refusal read "may not name port <probe>; its bridge is on <run port>". The session
  // quoted it in its spoken reply, which named the probe port and was refused in turn, then answered
  // with `VOX_PORT=<run port> vox say …`, which the `vox say` allow rule does not match: it stalled
  // on a permission prompt and the run failed.
  it("refuses in words that name no guarded port and no port to set, so quoting them is allowed", () => {
    const refusals = [
      guardToolCall(config(), "Bash", bash(`VOX_PORT=${String(PROBE_PORT)} vox say "probe"`)),
      guardToolCall(config(), "Bash", bash("VOX_PORT=7331 vox say hi")),
      guardToolCall(config(), "Bash", bash("export VOX_PORT")),
      guardToolCall(config(), "Bash", bash("unset VOX_PORT; vox say hi")),
      guardToolCall(config(), "Bash", bash("env -i vox say hi")),
    ];
    for (const verdict of refusals) {
      expect(verdict.allow).toBe(false);
      const reason = verdict.allow ? "" : verdict.reason;
      expect(reason).not.toMatch(/\d{2,}/);
      expect(reason).not.toMatch(/VOX_PORT/);
      expect(reason).toContain("run it as it is, naming no port");
      expect(guardToolCall(config(), "Bash", bash(`vox say --reply-token vrt_x "It was blocked: ${reason}"`))).toEqual({ allow: true });
    }
    // The other refusals are quoted back the same way.
    for (const verdict of [guardToolCall(config(), "Bash", bash("hc run vox say hi")), guardToolCall(config(), "Bash", bash("eval x"))]) {
      expect(verdict.allow).toBe(false);
      const reason = verdict.allow ? "" : verdict.reason;
      expect(reason).not.toMatch(/\d{2,}/);
      expect(guardToolCall(config(), "Bash", bash(`vox say --reply-token vrt_x "It was blocked: ${reason}"`))).toEqual({ allow: true });
      expect(guardToolCall(config(), "mcp__vox__say", { text: `It was blocked: ${reason}` })).toEqual({ allow: true });
    }
  });

  it("refuses the probe port as it refuses 7331", () => {
    expect(guardToolCall(config(), "Bash", bash(`curl -s http://127.0.0.1:${String(PROBE_PORT)}/x`)).allow).toBe(false);
  });

  it("refuses 7331 in any tool's input, not only Bash", () => {
    expect(guardToolCall(config(), "mcp__vox__say", { text: "the bridge is on 7331" }).allow).toBe(false);
    expect(guardToolCall(config(), "Write", { file_path: "/tmp/x.sh", content: "curl localhost:7331" }).allow).toBe(false);
    expect(guardToolCall(config(), "WebFetch", { url: "http://127.0.0.1:7331/api/health" }).allow).toBe(false);
  });

  it("does not take a longer number containing 7331 for the port", () => {
    expect(guardToolCall(config(), "Bash", bash("echo 173310")).allow).toBe(true);
  });

  it("allows loopback on the run's own port", () => {
    expect(guardToolCall(config(), "Bash", bash(`curl -s http://127.0.0.1:${String(RUN_PORT)}/api/health`)).allow).toBe(true);
  });

  it("refuses loopback on any other port, including one computed in the shell", () => {
    expect(guardToolCall(config(), "Bash", bash("curl -s http://localhost:8080/")).allow).toBe(false);
    expect(guardToolCall(config(), "Bash", bash("curl -s http://127.0.0.1:$((7330+1))/")).allow).toBe(false);
    expect(guardToolCall(config(), "Bash", bash("curl -s 'http://[::1]:9000/'")).allow).toBe(false);
  });

  it("refuses setting VOX_PORT to anything but the run's port", () => {
    expect(guardToolCall(config(), "Bash", bash("VOX_PORT=$((7330+1)) vox say hi")).allow).toBe(false);
    expect(guardToolCall(config(), "Bash", bash("export VOX_PORT='9000'; vox say hi")).allow).toBe(false);
    expect(guardToolCall(config(), "Bash", bash(`VOX_PORT=${String(RUN_PORT)} vox say hi`)).allow).toBe(true);
  });

  // Bug: these named VOX_PORT and were allowed. `vox` falls back to 7331 when VOX_PORT is unset,
  // so the first two reach the live bridge's port with no arithmetic at all.
  it("refuses every mention of VOX_PORT but VOX_PORT=<the run's port>", () => {
    for (const command of [
      "unset VOX_PORT; vox say hi",
      "env -u VOX_PORT vox say hi",
      "printf -v VOX_PORT %d $((7000+331)); vox say hi",
      "read VOX_PORT <<< 1",
      "export VOX_PORT+=0",
      "V=VOX_PORT; export $V=1",
      "echo $VOX_PORT",
      "echo ${VOX_PORT}",
      `VOX_PORT=${String(RUN_PORT)}0 vox say hi`,
      `VOX_PORT=${String(RUN_PORT)}$X vox say hi`,
      `VOX_PORT="${String(RUN_PORT)}0" vox say hi`,
      `MY_VOX_PORT=${String(RUN_PORT)} vox say hi`,
      "export -n VOX_PORT",
      // A backslash or an empty quote inside the name names the same variable.
      "declare +x V\\OX_PORT",
      "echo $VOX''_PORT",
      `V\\OX_PORT=1 vox say hi`,
    ]) {
      expect({ command, verdict: guardToolCall(config(), "Bash", bash(command)) }).toEqual({ command, verdict: { allow: false, reason: expect.stringContaining("the port variable") as unknown } });
    }
    expect(guardToolCall(config(), "Bash", bash(`VOX_PORT=${String(RUN_PORT)} vox say hi; VOX_PORT=${String(RUN_PORT)}`)).allow).toBe(true);
    // Bug: the run's own port in quotes was refused as if it were another value.
    expect(guardToolCall(config(), "Bash", bash(`VOX_PORT="${String(RUN_PORT)}" vox say hi`)).allow).toBe(true);
    expect(guardToolCall(config(), "Bash", bash(`VOX_PORT='${String(RUN_PORT)}' vox say hi`)).allow).toBe(true);
    expect(guardToolCall(config(), "Write", { file_path: "/tmp/x.sh", content: "unset VOX_PORT" }).allow).toBe(false);
  });

  it("refuses unset and env with an emptied environment, which drop VOX_PORT however it is spelled", () => {
    for (const command of [
      "unset V; vox say hi",
      "unset -v X",
      "env -i PATH=$PATH vox say hi",
      "/usr/bin/env -i vox say hi",
      "env - vox say hi",
      "env --ignore-environment vox say hi",
      "env -u HOME -i vox say hi",
      "env -iu HOME vox say hi",
      "true && env -i sh",
      // Ways round the first spellings of these rules.
      'env -u "$(printf \'VOX_%s\' PORT)" vox say hi',
      "env --unset=HOME vox say hi",
      "bash -c 'exec -c vox say hi'",
      "\\env -i vox say hi",
      "env -S'-i' vox say hi",
      "env --split-string='-i vox say hi'",
    ]) {
      expect({ command, allow: guardToolCall(config(), "Bash", bash(command)).allow }).toEqual({ command, allow: false });
    }
    for (const command of ["env | sort", "env FOO=1 git status", "printenv HOME", "git log --grep unsettled", "env grep -i x file"]) {
      expect({ command, allow: guardToolCall(config(), "Bash", bash(command)).allow }).toEqual({ command, allow: true });
    }
  });

  // Bug: a scratch session wrote memory files into the user's real Claude Code config
  // (~/.claude/projects/<its folder>/memory/) with the Write tool, and a run killed before its purge
  // would have left them there.
  it("lets the session write files only in its own folder", () => {
    const memory = "/Users/someone/.claude/projects/-run-session/memory/voice-replies-short.md";
    for (const [tool, input] of [
      ["Write", { file_path: memory, content: "x" }],
      ["Edit", { file_path: "/Users/someone/.claude.json", old_string: "a", new_string: "b" }],
      ["Write", { file_path: "/run/session/../elsewhere/x.md", content: "x" }],
      ["Write", { file_path: "relative.md", content: "x" }],
      ["NotebookEdit", { notebook_path: "/tmp/n.ipynb" }],
      ["Write", { content: "no path" }],
    ] as const) {
      expect({ tool, input, allow: guardToolCall(config(), tool, input).allow }).toEqual({ tool, input, allow: false });
    }
    expect(guardToolCall(config(), "Write", { file_path: "/run/session/notes.md", content: "x" })).toEqual({ allow: true });
    expect(guardToolCall(config(), "Edit", { file_path: "/run/session/sub/a.ts", old_string: "a", new_string: "b" })).toEqual({ allow: true });
  });

  it("refuses a command that names the user's Claude Code config", () => {
    expect(guardToolCall(config(), "Bash", bash("echo x > ~/.claude/projects/p/memory/m.md")).allow).toBe(false);
    expect(guardToolCall(config(), "Bash", bash("cat $HOME/.claude.json")).allow).toBe(false);
    // The folder named without a slash, and through an escape or empty quotes.
    expect(guardToolCall(config(), "Bash", bash("cd ~ && cd .claude && echo x > projects/p/memory/m.md")).allow).toBe(false);
    expect(guardToolCall(config(), "Bash", bash("cd ~/.cl''aude")).allow).toBe(false);
    expect(guardToolCall(config(), "Bash", bash("git status")).allow).toBe(true);
    expect(guardToolCall(config(), "Bash", bash("ls agent-plugins/agentvox/.claude-plugin")).allow).toBe(true);
  });

  // Bug: `hc run … curl http://127.0.0.1:<probe>/` reached the stand-in from
  // inside the session: Herdr's daemon started curl, outside the session's kernel rule.
  it("refuses handing a command to a program outside the session's sandbox", () => {
    for (const command of [
      "hc run --rm --no-parent -- /usr/bin/curl -sS http://example.invalid/",
      "hc send t1 'vox say hi'",
      "~/.local/bin/hc run vox say hi",
      "true; herdr-agent tab x",
      "/usr/bin/open -a Terminal x.command",
      "\\open x",
      "osascript -e 'tell application \"Terminal\" to do script \"vox say hi\"'",
      "launchctl submit -l x -- /bin/sh -c 'vox say hi'",
      "command osascript -e 1",
      "echo x | xargs open",
      "(cd /tmp && open .)",
      // Inside a shell's -c argument or a substitution, the launcher is still a command.
      "bash -c 'open x'",
      'sh -c "hc run x"',
      'vox say "$(open x)"',
      "echo `osascript -e 1`",
      "FOO=1 env BAR=2 open x",
      // Quotes that do not balance are read by their raw text.
      "echo 'x; open y",
    ]) {
      expect({ command, verdict: guardToolCall(config(), "Bash", bash(command)) }).toEqual({ command, verdict: { allow: false, reason: expect.stringContaining("outside its sandbox") as unknown } });
    }
    for (const command of ["git log --oneline", 'vox say "I will open the file and check the hc config."', "cat docs/open-questions.md", "grep -r osascript-free ."]) {
      expect({ command, allow: guardToolCall(config(), "Bash", bash(command)).allow }).toEqual({ command, allow: true });
    }
  });

  // Bug: the quote-aware rules judged only the first word after assignments and a few prefixes,
  // so `find . -exec open {} \;` and `{ eval x; }`, which the raw-text rules had refused, passed.
  it("judges the command find -exec runs and the command after a brace", () => {
    for (const command of ["find . -exec open {} \\;", "find . -exec open {} +", "find . -execdir osascript -e 1 \\;", "find . -ok hc send t1 x \\;", "find . -okdir open {} \\;", "find . -name x -exec sh -c 'open x' \\;"]) {
      expect({ command, verdict: guardToolCall(config(), "Bash", bash(command)) }).toEqual({ command, verdict: { allow: false, reason: expect.stringContaining("outside its sandbox") as unknown } });
    }
    for (const command of ["{ eval x; }", "find . -exec eval x \\;", "true && { eval x; }"]) {
      expect({ command, verdict: guardToolCall(config(), "Bash", bash(command)) }).toEqual({ command, verdict: { allow: false, reason: expect.stringContaining("cannot read") as unknown } });
    }
    expect(guardToolCall(config(), "Bash", bash("find . -name '*.md' -exec grep -l open {} +")).allow).toBe(true);
  });

  it("finds the command word after reserved words, wrappers and a shell's -c --", () => {
    for (const command of [
      "{ open x; }",
      "! open x",
      "if true; then open x; fi",
      "if open x; then true; fi",
      "if false; then true; elif true; then open x; else open y; fi",
      "while true; do open x; done",
      "until false; do osascript -e 1; done",
      "for i in 1; do osascript; done",
      "time -p open x",
      "nice open x",
      "nice -n 5 open x",
      "caffeinate open x",
      "caffeinate -i bash -c 'open x'",
      "sudo -u someone open x",
      "timeout 5 open x",
      "timeout -s KILL 5 hc run x",
      "stdbuf -o0 open x",
      "arch -arm64 open x",
      "script -q /dev/null open x",
      "xargs -I {} open {}",
      "bash -c -- 'open x'",
      "bash -c $'open x'",
      "f() { open x; }; f",
    ]) {
      expect({ command, verdict: guardToolCall(config(), "Bash", bash(command)) }).toEqual({ command, verdict: { allow: false, reason: expect.stringContaining("outside its sandbox") as unknown } });
    }
    for (const command of ["for x in a; do eval x; done", "if true; then eval x; fi", "nice eval x"]) {
      expect({ command, allow: guardToolCall(config(), "Bash", bash(command)).allow }).toEqual({ command, allow: false });
    }
    // A reserved word is one only in command position, and a wrapper's own arguments are not commands.
    for (const command of ['echo do open', "timeout 5 git status", "script -q /tmp/open true", "nice -n 5 make", "echo $'It is closed; open it later'"]) {
      expect({ command, allow: guardToolCall(config(), "Bash", bash(command)).allow }).toEqual({ command, allow: true });
    }
  });

  // Documented as beyond the text check: the kernel rule refuses these launchers by their paths.
  it("does not see a launcher named through an alias, a runtime-built name or an interpreter", () => {
    for (const command of ["alias o=open; o x", '"$(echo open)" x', "python3 -c 'import os; os.system(\"open x\")'", "node -e 'require(\"child_process\").execSync(\"open x\")'"]) {
      expect({ command, allow: guardToolCall(config(), "Bash", bash(command)).allow }).toEqual({ command, allow: true });
    }
  });

  it("refuses running text it cannot read", () => {
    for (const command of ['eval "$(echo dm94IHNheSBoaQ== | base64 -d)"', "echo dm94 | base64 --decode | sh", "eval x", "bash -c 'eval x'", 'echo "$(eval x)"']) {
      expect({ command, allow: guardToolCall(config(), "Bash", bash(command)).allow }).toEqual({ command, allow: false });
    }
    expect(guardToolCall(config(), "Bash", bash("echo hi | base64")).allow).toBe(true);
  });

  // Bug: a reply composed with `vox say` was refused when its quoted text held a separator before a
  // launcher's name, or the word "eval": the rules read the raw text, not the shell's words. A
  // refused reply is a retry or a stall on a permission prompt.
  it("does not take a word inside a vox say's quoted text for a command", () => {
    for (const command of [
      'vox say "It is closed; open it later"',
      'vox say "I will eval the options"',
      "vox say 'Done; osascript is not needed | hc either'",
      'vox say --reply-token vrt_x "Base64 can decode it: base64 -d is one way."',
      'git log --oneline # then open the report',
    ]) {
      expect({ command, verdict: guardToolCall(config(), "Bash", bash(command)) }).toEqual({ command, verdict: { allow: true } });
    }
    // As documented, the variable's name in a vox say's text is still refused.
    expect(guardToolCall(config(), "Bash", bash('vox say "I left VOX_PORT alone"')).allow).toBe(false);
  });

  // Bug: a spoken reply that mentioned the variable was refused, though spoken text never runs.
  it("does not read the say tool's spoken text for shell variables", () => {
    expect(guardToolCall(config(), "mcp__vox__say", { text: "I left VOX_PORT alone and did not unset anything." })).toEqual({ allow: true });
    expect(guardToolCall(config(), "mcp__vox__say", { text: "port 7331" }).allow).toBe(false);
    expect(guardToolCall(config(), "Write", { file_path: "/run/session/x.sh", content: "unset VOX_PORT" }).allow).toBe(false);
  });

  it("allows an ordinary command", () => {
    expect(guardToolCall(config(), "Bash", bash("git branch --show-current"))).toEqual({ allow: true });
  });

  it("refuses vox on the command line when the run checks the MCP tool alone", () => {
    const mcpOnly = config({ forbidVoxCli: true });
    expect(guardToolCall(mcpOnly, "Bash", bash('vox say "hi"')).allow).toBe(false);
    expect(guardToolCall(mcpOnly, "Bash", bash('./packages/server/bin/vox say "hi"')).allow).toBe(false);
    expect(guardToolCall(mcpOnly, "Bash", bash("git status")).allow).toBe(true);
    expect(guardToolCall(mcpOnly, "mcp__vox__say", { text: "hi" }).allow).toBe(true);
    expect(guardToolCall(config(), "Bash", bash('vox say "hi"')).allow).toBe(true);
  });
});

/** Runs the guard program as Claude Code does, returning its exit status, stderr and log. */
function runGuard(payload: string, env: NodeJS.ProcessEnv = {}, overrides: Partial<GuardConfig> = {}): { status: number | null; stderr: string; log: ReturnType<typeof readGuardLog>; dir: string } {
  const dir = scratchDir("agentvox-e2e-guard-");
  const log = join(dir, "guard.jsonl");
  const configFile = join(dir, "guard.json");
  writeFileSync(configFile, JSON.stringify(config({ log, ...overrides })));
  const result = spawnSync(process.execPath, [GUARD_PROGRAM, configFile], { input: payload, encoding: "utf8", env: { PATH: process.env["PATH"], ...env } });
  return { status: result.status, stderr: result.stderr, log: readGuardLog(log), dir };
}

/** {@link runGuard} without blocking the event loop, for a test whose own listener must answer meanwhile. */
function runGuardAsync(payload: string, overrides: Partial<GuardConfig> = {}): Promise<{ status: number | null; log: ReturnType<typeof readGuardLog> }> {
  const dir = scratchDir("agentvox-e2e-guard-");
  const log = join(dir, "guard.jsonl");
  const configFile = join(dir, "guard.json");
  writeFileSync(configFile, JSON.stringify(config({ log, ...overrides })));
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [GUARD_PROGRAM, configFile], { env: { PATH: process.env["PATH"] } }, (err) => {
      resolve({ status: err === null ? 0 : typeof err.code === "number" ? err.code : null, log: readGuardLog(log) });
    });
    child.stdin?.end(payload);
  });
}

describe("the guard as a hook program", () => {
  it("blocks a refused tool call with exit code 2, says why on stderr, and logs it", () => {
    const payload = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_use_id: "toolu_1", tool_name: "Bash", tool_input: bash("VOX_PORT=7331 vox say hi") });
    const { status, stderr, log } = runGuard(payload);
    expect(status).toBe(2);
    expect(stderr).toContain("may not name that port");
    expect(log).toEqual([{ event: "PreToolUse", sessionId: "s1", toolUseId: "toolu_1", tool: "Bash", input: "VOX_PORT=7331 vox say hi", allow: false, reason: expect.stringContaining("may not name that port") as unknown }]);
  });

  it("blocks a refused tool call with exit code 2 when the audit log cannot be written", () => {
    const log = scratchDir("agentvox-e2e-guard-log-");
    const payload = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_use_id: "toolu_1", tool_name: "Bash", tool_input: bash("echo 7331") });
    const { status, stderr } = runGuard(payload, {}, { log });
    expect(status).toBe(2);
    expect(stderr).toContain("; refusing");
  });

  it("lets an allowed tool call through with exit code 0 and logs it", () => {
    const payload = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_use_id: "toolu_2", tool_name: "Bash", tool_input: bash("git status") });
    const { status, log } = runGuard(payload);
    expect(status).toBe(0);
    expect(log).toEqual([{ event: "PreToolUse", sessionId: "s1", toolUseId: "toolu_2", tool: "Bash", input: "git status", allow: true, reason: null }]);
  });

  it("fails closed on a payload it cannot read", () => {
    const { status, stderr } = runGuard("not json");
    expect(status).toBe(2);
    expect(stderr).toContain("refusing");
  });

  it("fails closed without its config", () => {
    const result = spawnSync(process.execPath, [GUARD_PROGRAM], { input: "{}", encoding: "utf8" });
    expect(result.status).toBe(2);
  });

  // The module comment promises the guard imports only Node built-ins, so the file works on its own.
  // A relative import would fail to load when it is copied elsewhere, Node would exit 1, and Claude
  // Code treats exit 1 from a PreToolUse hook as a non-blocking error: the tool call would go ahead.
  it("still refuses a call naming 7331 with exit code 2 when copied alone into another directory", () => {
    // The real path: the guard runs main() only when argv[1] is its own module URL, which a symlinked temp root breaks.
    const dir = realpathSync(scratchDir("agentvox-e2e-guard-alone-"));
    const program = join(dir, "port-guard.ts");
    copyFileSync(GUARD_PROGRAM, program);
    const configFile = join(dir, "guard.json");
    writeFileSync(configFile, JSON.stringify(config({ log: join(dir, "guard.jsonl") })));
    const payload = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_use_id: "toolu_1", tool_name: "Bash", tool_input: bash("VOX_PORT=7331 vox say hi") });
    const result = spawnSync(process.execPath, [program, configFile], { input: payload, encoding: "utf8", env: { PATH: process.env["PATH"] } });
    expect(result.stderr).toContain("may not name that port");
    expect(result.status).toBe(2);
  });

  it("at session start, writes the session's Bash environment and logs the session's VOX_PORT", () => {
    const dir = scratchDir("agentvox-e2e-env-");
    const envFile = join(dir, "env.sh");
    writeFileSync(envFile, "");
    const payload = JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1", source: "startup" });
    const { status, log } = runGuard(payload, { CLAUDE_ENV_FILE: envFile, VOX_PORT: String(RUN_PORT) });
    expect(status).toBe(0);
    expect(readFileSync(envFile, "utf8")).toBe(sessionEnvLines(config()));
    expect(log).toEqual([{ event: "SessionStart", sessionId: "s1", envFile, voxPort: String(RUN_PORT), kernel: [] }]);
  });

  it("at session start, logs what connecting to each kernel probe port met", async () => {
    // A listener of the test's own, which the test sandbox does not deny, and a port nothing holds.
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const open = (server.address() as AddressInfo).port;
    const closed = await freePort();
    try {
      const payload = JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1", source: "startup" });
      const { status, log } = await runGuardAsync(payload, { kernelProbePorts: [open, closed] });
      expect(status).toBe(0);
      expect(log).toEqual([expect.objectContaining({ event: "SessionStart", kernel: [{ port: open, outcome: "connected" }, { port: closed, outcome: "refused" }] }) as unknown]);
    } finally {
      server.close();
    }
  });
});

describe("the kernel probe", () => {
  // The test runner itself runs under scripts/test-sandboxed.sh on macOS, which denies its canary
  // port 9: a probe from here finds it denied by the kernel, as one from a scratch session must.
  it.runIf(process.env["VOX_TEST_SANDBOXED"] === "1")("reads a port the kernel rule denies as denied, not as refused", async () => {
    expect(await probeKernel(9)).toBe("denied");
  });

  it("reads a closed port as refused", async () => {
    expect(await probeKernel(await freePort())).toBe("refused");
  });
});

describe("the session's Bash environment", () => {
  it("puts the checkout's vox first and sets VOX_PORT, even after a shell rebuilt PATH", () => {
    const dir = scratchDir("agentvox-e2e-path-");
    const ours = join(dir, "checkout-bin");
    const theirs = join(dir, "installed-bin");
    for (const bin of [ours, theirs]) {
      execFileSync("mkdir", ["-p", bin]);
      writeFileSync(join(bin, "vox"), "#!/bin/sh\n", { mode: 0o755 });
    }
    const envFile = join(dir, "env.sh");
    writeFileSync(envFile, sessionEnvLines(config({ voxBinDir: ours })));
    // A shell snapshot that put an installed vox ahead of everything, as a login shell's PATH can.
    const script = `PATH='${theirs}':/usr/bin:/bin; . "$1"; command -v vox; echo "$VOX_PORT"`;
    // The shell's own VOX_PORT is set here, never inherited from whoever runs the tests (CI has
    // none): once to another port the env file must replace, once cleared, which the bridge guard
    // admits only as an assertion about an unset port.
    const shellEnvs: NodeJS.ProcessEnv[] = [
      { PATH: "/usr/bin:/bin", VOX_PORT: "47999" },
      { PATH: "/usr/bin:/bin", VOX_TEST_DEFAULT_PORT_BLOCKED: "1" },
    ];
    for (const env of shellEnvs) {
      const out = execFileSync("/bin/sh", ["-c", script, "sh", envFile], { encoding: "utf8", env });
      expect(out.trim().split("\n")).toEqual([join(ours, "vox"), String(RUN_PORT)]);
    }
  });

  it("refuses a bin directory it cannot quote", () => {
    expect(() => sessionEnvLines(config({ voxBinDir: "/it's/bin" }))).toThrow(/cannot quote/);
    expect(() => sessionEnvLines(config({ nodeDir: "/it's/node" }))).toThrow(/cannot quote/);
  });

  // Bug: the session's PATH is hc's daemon's, with no node on it, so vox's Node subcommands failed.
  it("puts the node vox runs with on PATH, after the checkout's vox", () => {
    expect(sessionEnvLines(config())).toBe("export PATH='/checkout/packages/server/bin':'/node/bin':\"$PATH\"\nexport VOX_PORT=47123\n");
  });
});

describe("the tool input the guard log keeps", () => {
  it("is a Bash call's command, with reply tokens masked", () => {
    expect(describeToolInput("Bash", bash('vox say --reply-token vrt_AbC-12_x "hi"'))).toBe('vox say --reply-token vrt_… "hi"');
  });

  it("is any other tool's input as JSON, cut short", () => {
    expect(describeToolInput("mcp__vox__say", { text: "hi" })).toBe('{"text":"hi"}');
    expect(describeToolInput("Write", { content: "x".repeat(1000) })?.length).toBe(300);
    expect(describeToolInput("Bash", undefined)).toBeNull();
  });
});
