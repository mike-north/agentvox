/**
 * MCP and CLI parity for `doctor`: `vox doctor` and the MCP `doctor` tool, run against the same
 * real bridge, give the same report, and neither prints a secret the bridge holds.
 *
 * The bridge here is a real {@link AgentVoxServer} bound to a session whose messaging token and
 * inbox socket path are obviously fake. Both surfaces run as real processes (the CLI entry and
 * the stdio MCP server through tsx), as Claude's Bash tool and MCP host would run them.
 *
 * Expected text is written by hand from the report's wording; the secrets must appear nowhere.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 22; "cannot follow" item 14)
 * @see https://modelcontextprotocol.io/docs/concepts/tools
 */
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { readPackageVersion } from "../../src/package-version.js";
import { AgentVoxServer } from "../../src/server.js";

const run = promisify(execFile);
const SERVER_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI_ENTRY = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const MCP_ENTRY = fileURLToPath(new URL("../../src/mcp/voice-tools.ts", import.meta.url));

/** A messaging token and a socket path that must never reach either surface's output. */
const FAKE_TOKEN = "tok-test-not-real";
const FAKE_SOCKET = "/tmp/cc-socks/4242-not-real.sock";

let server: AgentVoxServer;
let port: number;
let client: Client | null;

beforeEach(async () => {
  client = null;
  server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
    publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
  });
  port = await server.listen();
  server.bindSession({
    sessionId: "s-42",
    socketPath: FAKE_SOCKET,
    token: FAKE_TOKEN,
    label: "proj",
    cwd: "/x/proj",
    interrupt: { kind: "none" },
  });
});

afterEach(async () => {
  await client?.close();
  await server.close();
});

async function cliReport(): Promise<{ stdout: string; stderr: string }> {
  return run(process.execPath, ["--import", "tsx", CLI_ENTRY, "doctor"], {
    cwd: SERVER_ROOT,
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", VOX_PORT: String(port), VOX_EVENTS_DIR: mkdtempSync(join(tmpdir(), "agentvox-events-")) },
  });
}

async function mcpReport(): Promise<string> {
  const host = new Client({ name: "uat-host", version: "0.0.0" }, { capabilities: {} });
  client = host;
  await host.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", MCP_ENTRY],
      cwd: SERVER_ROOT,
      env: { VOX_PORT: String(port) },
      stderr: "pipe",
    }),
  );
  const result = await host.callTool({ name: "doctor", arguments: {} });
  expect(result.isError).toBe(false);
  return (result.content as { type: string; text: string }[]).map((c) => c.text).join("\n");
}

describe("doctor on both agent surfaces", () => {
  it("gives the same report from vox doctor and the MCP tool", async () => {
    const cli = await cliReport();
    const mcp = await mcpReport();

    expect(cli.stderr).toBe("");
    expect(cli.stdout).toBe(`${mcp}\n`);
    expect(mcp).toBe(
      `Agent Vox bridge on port ${String(port)}\nRun: ${server.stateStore.run}, revision ${String(server.stateStore.rev)}\n` +
        `Version: ${readPackageVersion()}\n` +
        "Call: idle\nSession: proj (claude-code), id s-42, reachable, no activity yet\n" +
        "Requests in flight: none\nPermission: none pending\nRemote links: not configured",
    );
  });

  it("prints neither the messaging token nor the inbox socket path, on either surface", async () => {
    const cli = await cliReport();
    const mcp = await mcpReport();

    for (const output of [cli.stdout, cli.stderr, mcp]) {
      expect(output).not.toContain(FAKE_TOKEN);
      expect(output).not.toContain(FAKE_SOCKET);
      expect(output).not.toContain("cc-socks");
    }
  });
});
