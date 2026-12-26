/**
 * MCP and CLI parity for `doctor`: `vox doctor` and the MCP `doctor` tool, run against the same
 * real bridge, give the same report, and neither prints a secret the bridge holds.
 *
 * The bridge here is a real {@link AgentVoxServer} bound to a session whose messaging token and
 * inbox socket path are obviously fake. Both surfaces run as real processes (the CLI entry and
 * the stdio MCP server, from the run's bundle), as Claude's Bash tool and MCP host would run them.
 *
 * Expected text is written by hand from the report's wording; the secrets must appear nowhere.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 22; "cannot follow" item 14)
 * @see https://developers.cloudflare.com/r2/api/error-codes/#authentication-and-authorization-errors
 * @see https://developers.cloudflare.com/workers/wrangler/commands/r2/#r2-bucket-lifecycle-list
 * @see https://modelcontextprotocol.io/docs/concepts/tools
 */
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { readPackageVersion } from "../../src/package-version.js";
import { DOCTOR_HELP } from "../../src/doctor-command.js";
import { AgentVoxServer } from "../../src/server.js";
import { socketFetch } from "../../src/socket-http.js";
import { fakeStore } from "../mailbox/fake-store.js";
import { CLI_BUNDLE, MCP_BUNDLE } from "../support/server-build.js";
import { EXPIRE_CALLS, lifecycleAnswer, startFakeS3, versioningAnswer } from "./fake-s3.js";

const run = promisify(execFile);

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
    // The bridge's home is the one both surfaces run with, so they find its private socket.
    home,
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

/**
 * `vox doctor`'s output. A case comparing the surfaces starts this and {@link mcpReport} side by
 * side: they are independent readers of the same bridge, so it waits for the slower start-up, not
 * the sum of both.
 */
async function cliReport(extra: Record<string, string> = {}): Promise<{ stdout: string; stderr: string }> {
  return run(process.execPath, [CLI_BUNDLE, "doctor"], {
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
      args: [MCP_BUNDLE],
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
  it("reports a shell session's ID, listener state and queue on both surfaces", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    expect(await server.startShellSession(id)).toBe(true);
    const [cli, mcp] = await Promise.all([cliReport(), mcpReport()]);
    expect(cli.stdout).toBe(`${mcp}\n`);
    expect(mcp).toContain(`Shell: id ${id}, listen not waiting, 0 queued`);
  });
  // The help and the MCP tool's description say what the report holds; both name the bucket's rules.
  it("describes the bucket's versions and lifecycle rules in both the CLI help and the MCP tool", async () => {
    expect(DOCTOR_HELP).toContain("whether the phone link's bucket keeps\nobject versions and has the documented lifecycle rules");
    const host = new Client({ name: "uat-host", version: "0.0.0" }, { capabilities: {} });
    client = host;
    await host.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [MCP_BUNDLE],
        cwd: workdir,
        env: { VOX_PORT: String(port), HOME: home },
        stderr: "pipe",
      }),
    );
    const tool = (await host.listTools()).tools.find((t) => t.name === "doctor");
    expect(tool?.description).toContain("keeps object versions and has the documented lifecycle rules");
  });

  it("gives the same report from vox doctor and the MCP tool", async () => {
    const [cli, mcp] = await Promise.all([cliReport(), mcpReport()]);

    expect(cli.stderr).toBe("");
    expect(cli.stdout).toBe(`${mcp}\n`);
    expect(mcp).toBe(
      `Agent Vox bridge on port ${String(port)}\n` +
        // Both listeners are this bridge: the TCP port, and the socket answering with the same run.
        `Listeners: TCP 127.0.0.1:${String(port)} and the private socket ~/.agentvox/run/${String(port)}.sock\n` +
        `Run: ${server.stateStore.run}, revision ${String(server.stateStore.rev)}\n` +
        `Version: ${readPackageVersion()}\n` +
        "Call: idle\nSession: proj (claude-code), id s-42, reachable, no activity yet\n" +
        "Requests in flight: none\nPermission: none pending\nRemote links: not configured",
    );
  });

  it("prints neither the messaging token nor the inbox socket path, on either surface", async () => {
    const [cli, mcp] = await Promise.all([cliReport(), mcpReport()]);

    for (const output of [cli.stdout, cli.stderr, mcp]) {
      expect(output).not.toContain(FAKE_TOKEN);
      expect(output).not.toContain(FAKE_SOCKET);
      expect(output).not.toContain("cc-socks");
    }
  });

  // D34-style environment lines come from the one inspector, so both surfaces say the same.
  describe("environment lines", () => {
    const SANDBOX_SETTINGS =
      '{"sandbox": {"excludedCommands": ["vox say *", "vox doctor", "vox ready"]}, "permissions": {"allow": ["Bash(vox say:*)", "Bash(vox ready:*)"]}}';
    const SANDBOX_LINE = `Note: Claude Code's sandbox is on for this command, and it can refuse a connection to the bridge that is running. Add ${SANDBOX_SETTINGS} to your Claude Code user settings (~/.claude/settings.json); it exempts only a single command that begins with vox, with no VOX_PORT= prefix, full path, pipe, heredoc, && or ;. Or use the MCP tool; an organization's managed settings may not allow the exclusion`;
    const NO_CURL_LINE =
      "Warning: curl is not on this command's PATH: `vox say` can not run, and the hooks can not reach the bridge if Claude Code's own PATH lacks it too";
    const SANDBOX_UNREACHABLE = (p: number): string =>
      `Agent Vox could not be reached on port ${String(p)}. Claude Code's sandbox is on and is the likely cause: Agent Vox may well be running.`;

    it("says the sandbox is on, identically on both surfaces, when SANDBOX_RUNTIME=1", async () => {
      const [cli, mcp] = await Promise.all([cliReport({ SANDBOX_RUNTIME: "1" }), mcpReport({ SANDBOX_RUNTIME: "1", PATH: process.env["PATH"] ?? "/usr/bin:/bin" })]);

      expect(cli.stdout).toBe(`${mcp}\n`);
      expect(mcp.split("\n")).toContain(SANDBOX_LINE);
      expect(mcp).not.toContain("allowLocalBinding");
    });

    it.each([
      { excludedCommands: ["vox doctor"], missing: "vox say *" },
      { excludedCommands: ["vox say *"], missing: "vox doctor" },
      { excludedCommands: ["vox say *", "vox doctor"], missing: "vox ready" },
      { excludedCommands: ["vox say *", "vox doctor", "vox ready"], missing: null },
    ])("uses the same sandbox settings advice on both surfaces (missing: $missing)", async ({ excludedCommands, missing }) => {
      const settingsDir = join(home, ".claude");
      mkdirSync(settingsDir);
      writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({
        sandbox: { enabled: true, excludedCommands },
        permissions: { allow: ["Bash(vox say:*)", "Bash(vox ready:*)"] },
      }));

      const [cli, mcp] = await Promise.all([cliReport(), mcpReport()]);
      expect(cli.stdout).toBe(`${mcp}\n`);
      if (missing === null) {
        expect(mcp).not.toContain("sandbox may be blocking vox");
      } else {
        expect(mcp.split("\n")).toContain(
          `Claude Code's sandbox may be blocking vox. Merge ${SANDBOX_SETTINGS} into ~/.claude/settings.json and run each vox command on its own. If a managed policy forbids exclusions, use the MCP tools.`,
        );
      }
    });

    it("says nothing about the sandbox outside it", async () => {
      const cli = await cliReport();

      expect(cli.stdout).not.toMatch(/sandbox/i);
    });

    it("says hooks can not reach the bridge when curl is missing, identically on both surfaces", async () => {
      const empty = mkdtempSync(join(tmpdir(), "agentvox-nopath-"));
      const [cli, mcp] = await Promise.all([cliReport({ PATH: empty }), mcpReport({ PATH: empty })]);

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
      const failed = await run(process.execPath, [CLI_BUNDLE, "doctor"], {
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
      const failed = await run(process.execPath, [CLI_BUNDLE, "doctor"], {
        cwd: workdir,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, VOX_PORT: String(port) },
      }).catch((error: unknown) => error as { stderr: string; code: number });

      const { stderr } = failed as { stderr: string };
      expect(stderr.split("\n")[0]).toBe(
        `vox: Agent Vox is not running on port ${String(port)}; start it with /agentvox:vox`,
      );
      expect(stderr).not.toMatch(/sandbox/i);
      expect(stderr).not.toContain("Phone link signing:");
    });
  });

  it("does not claim signing is ready when phone links are not configured", async () => {
    const response = await socketFetch(port, home)("http://127.0.0.1/api/phone-link-readiness");
    expect(response.status).toBe(404);
  });

  it("reports the bridge's unavailable signing credentials on both doctor surfaces", async () => {
    await server.close();
    const fake = fakeStore();
    const store = { ...fake.store, credentialExpiry: () => Promise.reject(Object.assign(new Error("sensitive upstream detail"), { name: "CredentialsProviderError" })) };
    server = new AgentVoxServer({ config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake",
      mailbox: { bucket: "fake-bucket", region: "us-test-1" } }, mailboxStore: store,
      publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")), home });
    port = await server.listen();
    const [cli, mcp] = await Promise.all([cliReport(), mcpReport()]);
    expect(cli.stdout).toBe(`${mcp}\n`);
    expect(mcp).toContain("Phone link signing: storage credentials are missing, invalid or expired");
    expect(mcp).not.toContain("sensitive upstream detail");
  });

  // The bucket lines come from the one inspector, so both surfaces give the same ones.
  describe("the phone link's bucket", () => {
    /** Makes the bridge advertise phone links while doctor reads bucket settings in each child. */
    async function listenWithMailbox(bucket: string, region: string): Promise<void> {
      await server.close();
      server = new AgentVoxServer({
        config: {
          ...DEFAULT_CONFIG,
          port: 0,
          openBrowser: false,
          openaiApiKey: "test-key-not-real",
          openaiProjectId: "test-project",
          mailbox: { bucket, region },
        },
        mailboxStore: fakeStore().store,
        publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
        // The same home both surfaces run with, so they find this bridge's private socket.
        home,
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
    }

    it("leaves broadly readable settings unchanged while both surfaces report their permission issue and bucket", async () => {
      const s3 = await startFakeS3();
      s3.answers = {
        versioning: versioningAnswer("Enabled"),
        lifecycle: lifecycleAnswer([EXPIRE_CALLS]),
      };
      await listenWithMailbox("parity-bucket", "us-east-1");
      const settingsFile = join(home, ".agentvox", ".env");
      writeFileSync(settingsFile, "VOX_MAILBOX_BUCKET=parity-bucket\nAWS_REGION=us-east-1\n");
      chmodSync(settingsFile, 0o644);
      const bucketEnv = {
        VOX_MAILBOX_ENDPOINT: s3.endpoint,
        NODE_EXTRA_CA_CERTS: s3.certificatePath,
        AWS_ACCESS_KEY_ID: "not-real",
        AWS_SECRET_ACCESS_KEY: "not-real",
      };
      try {
        const [cli, mcp] = await Promise.all([cliReport(bucketEnv), mcpReport(bucketEnv)]);
        const settingsMode = statSync(settingsFile).mode & 0o777;

        expect(cli.stdout).toBe(`${mcp}\n`);
        for (const output of [cli.stdout, mcp]) {
          expect(output).toContain(
            "Note: ~/.agentvox/.env can be read by other users. Restrict access and treat its keys as seen.",
          );
          expect(output).toContain("Note: phone link bucket checks use this process's storage settings and credentials.");
          expect(output.split("\n").filter((line) => line.startsWith("Phone link bucket"))).toEqual([
            "Phone link bucket versioning: enabled",
            'Phone link bucket lifecycle rules: missing remove-expired-delete-markers; apply lifecycle.json so call objects and older versions expire (docs/phone-link.md, "Bucket setup")',
          ]);
        }
        expect(settingsMode).toBe(0o644);
        expect(s3.requests.length).toBeGreaterThan(0);
        expect(s3.requests.every((r) => r.startsWith("GET "))).toBe(true);
        for (const output of [cli.stdout, mcp]) {
          expect(output).not.toContain("not-real");
          expect(output).not.toContain("parity-bucket");
        }
      } finally {
        await s3.close();
      }
    });

    it("reports unpinned R2 links and a refused lifecycle read on both surfaces without exposing the bucket or account", async () => {
      const bucket = "private-r2-parity-bucket";
      const account = "facefacefacefacefacefacefaceface";
      const hostname = `${account}.eu.r2.cloudflarestorage.com`;
      const s3 = await startFakeS3();
      try {
        s3.answers.lifecycle = { error: "AccessDenied", status: 403, message: `Access to ${bucket} at ${hostname} denied` };
        await listenWithMailbox(bucket, "auto");

        // Keep the R2 hostname through SDK endpoint resolution and signing. Only the final HTTPS
        // transport goes to the local fixture, and it refuses any other destination.
        const preload = join(workdir, "offline-r2.cjs");
        const fixturePort = new URL(s3.endpoint).port;
        writeFileSync(preload, `
          const https = require("node:https");
          const request = https.request;
          https.request = (options, callback) => {
            if (options.host !== ${JSON.stringify(`${bucket}.${hostname}`)}) {
              throw new Error("Unexpected HTTPS destination in the R2 doctor fixture");
            }
            return request({ ...options, host: "127.0.0.1", port: ${fixturePort}, servername: "" }, callback);
          };
        `);
        const bucketEnv = {
          VOX_MAILBOX_BUCKET: bucket,
          VOX_MAILBOX_ENDPOINT: `https://${hostname}`,
          AWS_REGION: "auto",
          AWS_ACCESS_KEY_ID: "fake-r2-id",
          AWS_SECRET_ACCESS_KEY: "fake-r2-secret",
          AWS_EC2_METADATA_DISABLED: "true",
          NODE_EXTRA_CA_CERTS: s3.certificatePath,
          NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
        };
        const [cli, mcp] = await Promise.all([cliReport(bucketEnv), mcpReport(bucketEnv)]);

        expect(cli.stdout).toBe(`${mcp}\n`);
        expect(mcp.split("\n").filter((line) => line.startsWith("Phone link bucket"))).toEqual([
          "Phone link bucket versioning: this storage does not keep object versions, so phone pages are not pinned; keep the bucket to a single writer (docs/phone-link.md)",
          "Phone link bucket lifecycle rules: the storage token cannot read bucket settings. This is expected for an object-only token scoped to this bucket. If phone links also fail, check that the token is scoped to the configured bucket. Run npx wrangler r2 bucket lifecycle list <bucket> --jurisdiction eu with bucket administration access to see the rules.",
        ]);
        for (const output of [cli.stdout, cli.stderr, mcp]) {
          expect(output).not.toContain(bucket);
          expect(output).not.toContain(account);
        }
        expect(s3.requests).toEqual(["GET /?lifecycle=", "GET /?lifecycle="]);
      } finally {
        await s3.close();
      }
    });
  });
});
