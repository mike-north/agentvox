/**
 * MCP and CLI parity for `ready`: `vox ready` and the MCP `ready` tool, run as real processes
 * against the same real bridge, give the same answer, bind only the caller's own session, open
 * the page only when it was readied, and never start a call.
 *
 * The browser opener is a stand-in first on `PATH` (`open` and `xdg-open`) that records the URL
 * it was given, so no browser starts. Expected text is written by hand from `ready-command.ts`'s
 * wording and the outcomes in `readyResultSchema`.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-09-ready-call.md
 * @see https://modelcontextprotocol.io/docs/concepts/tools
 */
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoundSession } from "../../src/claude/bound-session.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import { AgentVoxServer } from "../../src/server.js";
import { CLI_BUNDLE, MCP_BUNDLE } from "../support/server-build.js";

const run = promisify(execFile);

let home: string;
let workdir: string;
let openerBin: string;
let openedLog: string;
let server: AgentVoxServer;
let port: number;
let client: Client | null;
let resolveBound: (id: string) => Promise<BoundSession>;
let browserTabTitle: string | null;

function sessionFor(sessionId: string): BoundSession {
  return { sessionId, socketPath: `/tmp/cc-socks/${sessionId}.sock`, token: "tok-test-not-real", label: `proj-${sessionId}`, cwd: `/x/proj-${sessionId}`, interrupt: { kind: "none" } };
}

/** Records opener requests without launching a browser. The optional gate survives environment scrubbing. */
function installOpener(gate?: { readonly release: string; readonly waiting: string }): void {
  const waitForRelease = gate === undefined ? "" : `
gate='${gate.release}'
: > '${gate.waiting}'
attempt=0
while [ ! -e "$gate" ] && [ "$attempt" -lt 300 ]; do
  sleep 0.1
  attempt=$((attempt + 1))
done
[ -e "$gate" ] || exit 1
`;
  for (const name of ["open", "xdg-open"]) {
    const script = join(openerBin, name);
    writeFileSync(script, `#!/bin/sh
${waitForRelease}
printf '%s\\n' "$*" >> '${openedLog}'
`);
    chmodSync(script, 0o755);
  }
}

beforeEach(async () => {
  client = null;
  resolveBound = (id) => Promise.resolve(sessionFor(id));
  browserTabTitle = null;
  home = mkdtempSync(join(tmpdir(), "vh-"));
  workdir = mkdtempSync(join(tmpdir(), "agentvox-work-"));
  mkdirSync(join(home, ".agentvox"));
  openerBin = mkdtempSync(join(tmpdir(), "agentvox-opener-"));
  openedLog = join(openerBin, "opened.log");
  installOpener();
  server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
    publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
    home,
    commands: {
      run: (file, args) => {
        if (file === "pgrep" && args[1] === "Google Chrome" && browserTabTitle !== null) {
          return Promise.resolve("123\n");
        }
        if (file === "osascript" && browserTabTitle !== null &&
          !args.slice(4, 6).some((excludedTitle) => browserTabTitle?.includes(excludedTitle)) &&
          (args[6] === undefined || args[6] === "" || args[6] === browserTabTitle)) {
          return Promise.resolve("focused\n");
        }
        return Promise.reject(new Error("No matching tab."));
      },
      close: () => Promise.resolve(),
    },
    socketValidationSupported: () => Promise.resolve(true),
    resolveBoundSession: (id) => resolveBound(id),
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
  });
  port = await server.listen();
});

afterEach(async () => {
  await client?.close();
  await server.close();
});

/** The environment both surfaces run with: this bridge's home and port, and the stand-in opener. */
function env(extra: Record<string, string>): Record<string, string> {
  return {
    PATH: `${openerBin}${delimiter}${process.env["PATH"] ?? "/usr/bin:/bin"}`,
    HOME: home,
    VOX_PORT: String(port),
    VOX_EVENTS_DIR: mkdtempSync(join(tmpdir(), "agentvox-events-")),
    ...extra,
  };
}

async function cliReady(extra: Record<string, string> = {}, args: string[] = []): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI_BUNDLE, "ready", ...args], { cwd: workdir, env: env(extra) });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const failed = err as { code: number; stdout: string; stderr: string };
    return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
  }
}

async function mcpReady(extra: Record<string, string> = {}, signal?: AbortSignal): Promise<{ isError: boolean; text: string }> {
  const host = new Client({ name: "uat-host", version: "0.0.0" }, { capabilities: {} });
  client = host;
  await host.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_BUNDLE], cwd: workdir, env: env(extra), stderr: "pipe" }));
  const result = await host.callTool({ name: "ready", arguments: {} }, undefined, signal === undefined ? undefined : { signal });
  return { isError: result.isError === true, text: (result.content as { text: string }[]).map((c) => c.text).join("\n") };
}

function opened(): string[] {
  return existsSync(openedLog) ? readFileSync(openedLog, "utf8").trim().split("\n") : [];
}

const READY_TEXT = (url: string): string =>
  `Ready: Agent Vox is set to talk to this session (proj-s-thread). Asked the browser to open the Agent Vox page; if it did not appear, the user can open ${url}. No call has started; tell the user to press Call there when they want to talk.`;

describe("ready on both agent surfaces", () => {
  it("vox ready binds the caller's own session, opens the page and starts no call", async () => {
    const res = await cliReady({ CLAUDE_CODE_SESSION_ID: "s-thread" });
    const url = `http://127.0.0.1:${String(port)}/`;
    expect(res).toEqual({ code: 0, stdout: `${READY_TEXT(url)}\n`, stderr: "" });
    expect(server.stateStore.state.session?.id).toBe("s-thread");
    expect(server.stateStore.state.call).toMatchObject({ phase: "idle", placement: null });
    await vi.waitFor(() => { expect(opened()).toEqual([url]); });
  });

  it("keeps the MCP opener gated despite environment scrubbing until the tool result arrives", async () => {
    const gate = { release: join(openerBin, "release"), waiting: join(openerBin, "waiting") };
    installOpener(gate);
    const url = `http://127.0.0.1:${String(port)}/`;
    try {
      const res = await mcpReady({ CLAUDE_CODE_SESSION_ID: "s-thread" });
      expect(res).toEqual({ isError: false, text: READY_TEXT(url) });
      expect(server.stateStore.state.session?.id).toBe("s-thread");
      await vi.waitFor(() => { expect(existsSync(gate.waiting)).toBe(true); });
      expect(opened()).toEqual([]);
    } finally {
      writeFileSync(gate.release, "");
    }
    await vi.waitFor(() => { expect(opened()).toEqual([url]); });
  });

  it.skipIf(process.platform !== "darwin").each(["MCP", "CLI"] as const)("%s ready opens a fresh page when the only tab has ended", async (surface) => {
    browserTabTitle = "Agent Vox · call ended";
    const extra = { CLAUDE_CODE_SESSION_ID: "s-thread" };
    const url = `http://127.0.0.1:${String(port)}/`;
    if (surface === "MCP") {
      expect(await mcpReady(extra)).toEqual({ isError: false, text: READY_TEXT(url) });
    } else {
      expect(await cliReady(extra)).toEqual({ code: 0, stdout: `${READY_TEXT(url)}\n`, stderr: "" });
    }
    expect(server.stateStore.state.call).toMatchObject({ phase: "idle", placement: null });
    await vi.waitFor(() => { expect(opened()).toEqual([url]); });
  });

  it.skipIf(process.platform !== "darwin").each(["MCP", "CLI"] as const)("%s ready bypasses a pre-upgrade tab with no callable title", async (surface) => {
    browserTabTitle = "Agent Vox";
    const extra = { CLAUDE_CODE_SESSION_ID: "s-thread" };
    const url = `http://127.0.0.1:${String(port)}/`;
    if (surface === "MCP") {
      expect(await mcpReady(extra)).toEqual({ isError: false, text: READY_TEXT(url) });
    } else {
      expect(await cliReady(extra)).toEqual({ code: 0, stdout: `${READY_TEXT(url)}\n`, stderr: "" });
    }
    await vi.waitFor(() => { expect(opened()).toEqual([url]); });
  });

  it("both refuse, binding nothing, outside a Claude Code session", async () => {
    const [cli, mcp] = await Promise.all([cliReady(), mcpReady()]);
    const text = "Not readied: this must run inside a Claude Code session (CLAUDE_CODE_SESSION_ID is not set).";
    expect(cli).toEqual({ code: 1, stdout: "", stderr: `vox: ${text}\n` });
    expect(mcp).toEqual({ isError: true, text });
    expect(server.stateStore.state.session).toBeNull();
    expect(opened()).toEqual([]);
  });

  it("both leave a call placed from another session alone, and open nothing", async () => {
    const placed = await fetch(`http://127.0.0.1:${String(port)}${SURFACE_COMMANDS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ surface: { host: "claude-code", role: "control", id: "band-1" }, command: { type: "command", id: "c1", name: "call.place", args: { sessionId: "s-other" } } }),
    });
    expect(placed.status).toBe(200);
    const [cli, mcp] = await Promise.all([cliReady({ CLAUDE_CODE_SESSION_ID: "s-thread" }), mcpReady({ CLAUDE_CODE_SESSION_ID: "s-thread" })]);
    const text = "Not readied: a call is starting in proj-s-other. Nothing changed. The user can hang that call up first and then ask again.";
    expect(cli).toEqual({ code: 1, stdout: "", stderr: `vox: ${text}\n` });
    expect(mcp).toEqual({ isError: true, text });
    expect(server.stateStore.state.session?.id).toBe("s-other");
    expect(opened()).toEqual([]);
  });

  it("vox ready takes no arguments", async () => {
    const res = await cliReady({ CLAUDE_CODE_SESSION_ID: "s-thread" }, ["s-other"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("vox: ready takes no arguments (got s-other)");
    expect(server.stateStore.state.session).toBeNull();
  });

  it.each(["MCP", "CLI"])("%s abandonment disconnects ready during session lookup and opens nothing", async (surface) => {
    let release = (): void => undefined;
    const lookup = new Promise<BoundSession>((resolve) => {
      release = () => { resolve(sessionFor("s-thread")); };
    });
    let enter = (): void => undefined;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    resolveBound = () => {
      enter();
      return lookup;
    };
    const ready = vi.spyOn(server, "readyCall");
    const caller = new AbortController();
    const extra = { CLAUDE_CODE_SESSION_ID: "s-thread" };
    const request = surface === "MCP"
      ? mcpReady(extra, caller.signal)
      : run(process.execPath, [CLI_BUNDLE, "ready"], { cwd: workdir, env: env(extra), signal: caller.signal });
    const settled = request.catch((err: unknown) => err);
    try {
      await entered;
      caller.abort();
      expect(await settled).toBeInstanceOf(Error);
      await vi.waitFor(() => { expect(ready.mock.calls[0]?.[1]?.aborted).toBe(true); });
    } finally {
      release();
    }
    expect(await ready.mock.results[0]?.value).toMatchObject({ outcome: "unavailable" });
    expect(server.stateStore.state.session).toBeNull();
    expect(opened()).toEqual([]);
  });
});

describe("ready without a reachable private socket", () => {
  it("both report a missing socket even with a TCP listener and suggest vox doctor", async () => {
    const env = { CLAUDE_CODE_SESSION_ID: "s-thread", HOME: mkdtempSync(join(tmpdir(), "vh-missing-")) };
    const [cli, mcp] = await Promise.all([cliReady(env), mcpReady(env)]);
    const text = `Not readied: No Agent Vox bridge is reachable on the private socket for port ${String(port)}. Run vox doctor to check the bridge.`;
    expect(cli).toEqual({ code: 1, stdout: "", stderr: `vox: ${text}\n` });
    expect(mcp).toEqual({ isError: true, text });
    expect(server.stateStore.state.session).toBeNull();
    expect(opened()).toEqual([]);
  });

  it("both point a private socket permission refusal to the exact-command sandbox setup", async () => {
    const runDir = join(home, ".agentvox", "run");
    chmodSync(runDir, 0o000);
    try {
      const env = { CLAUDE_CODE_SESSION_ID: "s-thread" };
      const [cli, mcp] = await Promise.all([cliReady(env), mcpReady(env)]);
      expect(mcp.isError).toBe(true);
      expect(mcp.text).toContain("docs/configuration.md#ready-with-the-sandbox-on");
      expect(cli).toEqual({ code: 1, stdout: "", stderr: `vox: ${mcp.text}\n` });
      expect(opened()).toEqual([]);
    } finally {
      chmodSync(runDir, 0o700);
    }
  });
});
