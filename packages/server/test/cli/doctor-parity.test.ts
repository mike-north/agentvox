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
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { readPackageVersion } from "../../src/package-version.js";
import { AgentVoxServer } from "../../src/server.js";
import { fakeStore } from "../mailbox/fake-store.js";

const run = promisify(execFile);
/** tsx by address, since the processes run in a scratch directory where it cannot be found by name. */
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const CLI_ENTRY = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const MCP_ENTRY = fileURLToPath(new URL("../../src/mcp/voice-tools.ts", import.meta.url));

/** A messaging token and a socket path that must never reach either surface's output. */
const FAKE_TOKEN = "tok-test-not-real";
const FAKE_SOCKET = "/tmp/cc-socks/4242-not-real.sock";

/** A home and a working directory with no settings anywhere, so the configuration lines are fixed. */
let home: string;
let workdir: string;
let server: AgentVoxServer;
let port: number;
let client: Client | null;

beforeEach(async () => {
  client = null;
  home = mkdtempSync(join(tmpdir(), "agentvox-home-"));
  workdir = mkdtempSync(join(tmpdir(), "agentvox-work-"));
  mkdirSync(join(home, ".agentvox"));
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

async function cliReport(extra: Record<string, string> = {}): Promise<{ stdout: string; stderr: string }> {
  return run(process.execPath, ["--import", TSX, CLI_ENTRY, "doctor"], {
    cwd: workdir,
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: home,
      VOX_PORT: String(port),
      VOX_EVENTS_DIR: mkdtempSync(join(tmpdir(), "agentvox-events-")),
      ...extra,
    },
  });
}

async function mcpReport(extra: Record<string, string> = {}): Promise<string> {
  const host = new Client({ name: "uat-host", version: "0.0.0" }, { capabilities: {} });
  client = host;
  await host.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", TSX, MCP_ENTRY],
      cwd: workdir,
      env: { VOX_PORT: String(port), HOME: home, ...extra },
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

  // D34-style environment lines come from the one inspector, so both surfaces say the same.
  describe("environment lines", () => {
    const SANDBOX_SETTINGS =
      '{"sandbox": {"excludedCommands": ["vox say *", "vox doctor"]}, "permissions": {"allow": ["Bash(vox say:*)", "Bash(vox doctor:*)"]}}';
    const SANDBOX_LINE = `Note: Claude Code's sandbox is on for this command, and it can refuse a connection to the bridge that is running. Add ${SANDBOX_SETTINGS} to your Claude Code user settings (~/.claude/settings.json); it exempts only a single command that begins with vox, with no VOX_PORT= prefix, full path, pipe, heredoc, && or ;. Or use the MCP tool; an organization's managed settings may not allow the exclusion`;
    const NO_CURL_LINE =
      "Warning: curl is not on this command's PATH: `vox say` can not run, and the hooks can not reach the bridge if Claude Code's own PATH lacks it too";
    const SANDBOX_UNREACHABLE = (p: number): string =>
      `Agent Vox could not be reached on port ${String(p)}. Claude Code's sandbox is on and is the likely cause: Agent Vox may well be running.`;

    it("says the sandbox is on, identically on both surfaces, when SANDBOX_RUNTIME=1", async () => {
      const cli = await cliReport({ SANDBOX_RUNTIME: "1" });
      const mcp = await mcpReport({ SANDBOX_RUNTIME: "1", PATH: process.env["PATH"] ?? "/usr/bin:/bin" });

      expect(cli.stdout).toBe(`${mcp}\n`);
      expect(mcp.split("\n")).toContain(SANDBOX_LINE);
      expect(mcp).not.toContain("allowLocalBinding");
    });

    it("says nothing about the sandbox outside it", async () => {
      const cli = await cliReport();

      expect(cli.stdout).not.toMatch(/sandbox/i);
    });

    it("says hooks can not reach the bridge when curl is missing, identically on both surfaces", async () => {
      const empty = mkdtempSync(join(tmpdir(), "agentvox-nopath-"));
      const cli = await cliReport({ PATH: empty });
      const mcp = await mcpReport({ PATH: empty });

      expect(cli.stdout).toBe(`${mcp}\n`);
      expect(mcp.split("\n")).toContain(NO_CURL_LINE);
    });

    it("says nothing about curl when it is on the PATH", async () => {
      const cli = await cliReport();

      expect(cli.stdout).not.toMatch(/curl/);
    });

    it("keeps both lines, and leads with the sandbox as the likely cause, when no bridge answers", async () => {
      await server.close();
      const empty = mkdtempSync(join(tmpdir(), "agentvox-nopath-"));
      const failed = await run(process.execPath, ["--import", TSX, CLI_ENTRY, "doctor"], {
        cwd: workdir,
        env: { PATH: empty, HOME: home, VOX_PORT: String(port), SANDBOX_RUNTIME: "1" },
      }).catch((error: unknown) => error as { stderr: string; code: number });

      const { code, stderr } = failed as { stderr: string; code: number };
      expect(code).toBe(1);
      expect(stderr.split("\n")[0]).toBe(`vox: ${SANDBOX_UNREACHABLE(port)}`);
      expect(stderr).not.toContain("is not running");
      expect(stderr.split("\n")).toContain(SANDBOX_LINE);
      expect(stderr.split("\n")).toContain(NO_CURL_LINE);
    });

    it("still says the bridge is not running when no bridge answers outside the sandbox", async () => {
      await server.close();
      const failed = await run(process.execPath, ["--import", TSX, CLI_ENTRY, "doctor"], {
        cwd: workdir,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, VOX_PORT: String(port) },
      }).catch((error: unknown) => error as { stderr: string; code: number });

      const { stderr } = failed as { stderr: string };
      expect(stderr.split("\n")[0]).toBe(
        `vox: Agent Vox is not running on port ${String(port)}; start it with /vox:voice`,
      );
      expect(stderr).not.toMatch(/sandbox/i);
    });
  });

  // The bucket line comes from the one inspector, so both surfaces say the same.
  describe("the phone link's bucket", () => {
    const UNPINNED =
      'Note: the phone link\'s bucket does not keep object versions, so its phone page is not pinned: anyone who can write to the bucket could swap the page under a link. Turn on versioning once to fix it (docs/phone-link.md, "Pin the phone page")';

    it("reports an unversioned bucket identically from vox doctor and the MCP tool, with one read-only request", async () => {
      const requests: string[] = [];
      const s3 = createHttpServer((req, res) => {
        requests.push(`${req.method ?? ""} ${req.url ?? ""}`);
        res
          .writeHead(200, { "content-type": "application/xml" })
          .end('<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>');
      });
      await new Promise<void>((resolve) => s3.listen(0, "127.0.0.1", resolve));
      await server.close();
      server = new AgentVoxServer({
        config: {
          ...DEFAULT_CONFIG,
          port: 0,
          openBrowser: false,
          openaiApiKey: "test-key-not-real",
          openaiProjectId: "test-project",
          mailbox: { bucket: "parity-bucket", region: "us-east-1" },
        },
        mailboxStore: fakeStore().store,
        publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
        presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
      });
      port = await server.listen();
      const bucketEnv = {
        VOX_MAILBOX_BUCKET: "parity-bucket",
        AWS_REGION: "us-east-1",
        AWS_ENDPOINT_URL: `http://127.0.0.1:${String((s3.address() as AddressInfo).port)}`,
        AWS_ACCESS_KEY_ID: "not-real",
        AWS_SECRET_ACCESS_KEY: "not-real",
      };
      try {
        const cli = await cliReport(bucketEnv);
        const mcp = await mcpReport(bucketEnv);

        expect(cli.stdout).toBe(`${mcp}\n`);
        expect(mcp.split("\n")).toContain(UNPINNED);
        expect(requests).toEqual(["GET /parity-bucket/?versioning=", "GET /parity-bucket/?versioning="]);
        for (const output of [cli.stdout, mcp]) {
          expect(output).not.toContain("not-real");
          expect(output).not.toContain("parity-bucket");
        }
      } finally {
        await new Promise<void>((resolve) => {
          s3.close(() => {
            resolve();
          });
        });
      }
    });
  });
});
