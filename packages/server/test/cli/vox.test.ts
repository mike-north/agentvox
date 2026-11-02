/**
 * UAT for the `vox` command line: the real script runs as a subprocess, as Claude's Bash tool
 * or a user's shell would run it.
 *
 * `vox say` runs against the real `/api/*` routes with fake dependencies; the tests check what
 * reaches the bridge (field decoding, the session tag) and what Claude sees (stdout, stderr,
 * exit status). The Node subcommands (`start`, `mcp`, `--version`) run from an installed-looking
 * copy of the package reached through a PATH symlink, whose `dist/` entries link to the
 * TypeScript sources and run through tsx, so dispatch is exercised end to end without a build.
 *
 * @see https://curl.se/docs/manpage.html#--data-urlencode
 * @see https://url.spec.whatwg.org/#application/x-www-form-urlencoded
 * @see https://code.claude.com/docs/en/env-vars (CLAUDE_CODE_SESSION_ID)
 */
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ClaudeEvent, ServerStatus } from "../../src/core/contracts.js";
import { registerApiRoutes } from "../../src/http/api.js";
import { Router } from "../../src/http/router.js";
import { readPackageVersion } from "../../src/package-version.js";
import { listen, type RunningServer } from "../http/helpers.js";

const SCRIPT = fileURLToPath(new URL("../../bin/vox", import.meta.url));
const SERVER_ROOT = fileURLToPath(new URL("../..", import.meta.url));
/** The real node binary first on PATH: a version-manager shim may not survive a stripped env. */
const NODE_PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;
/** Lets `node dist/…` run the linked TypeScript sources; resolved from SERVER_ROOT, the cwd. */
const NODE_ENV_FOR_SOURCES = { PATH: NODE_PATH, NODE_OPTIONS: "--import tsx" };
const STATUS: ServerStatus = {
  boundSession: null,
  voiceConnected: false,
  voiceMuted: false,
  activeDelegationId: null,
  pendingPermission: null,
  hooksSeen: false,
  mailbox: null,
};

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

let server: RunningServer;
let events: ClaudeEvent[];
let port: number;

beforeEach(async () => {
  events = [];
  const router = new Router();
  registerApiRoutes(router, {
    createVoiceSession: () => Promise.reject(new Error("unused")),
    getStatus: () => STATUS,
    onEvent: (e) => events.push(e),
    bind: () => Promise.resolve(STATUS),
    endConversation: () => undefined,
    endVoice: () => Promise.resolve(false),
    setMuted: () => false,
    focusPage: () => Promise.resolve(false),
    mintMailboxLink: null,
  });
  server = await listen(router);
  port = Number(new URL(server.baseUrl).port);
});

afterEach(async () => {
  await server.close();
});

interface RunOptions {
  readonly input?: string;
  readonly env?: Record<string, string>;
  /** Which `vox` to run; defaults to the script in this package. */
  readonly command?: string;
}

/** Runs the script asynchronously (the bridge lives in this process) with an optional stdin. */
function run(args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.command ?? SCRIPT, args, {
      cwd: SERVER_ROOT,
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        VOX_PORT: String(port),
        CLAUDE_CODE_SESSION_ID: "s-42",
        ...opts.env,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(opts.input ?? "");
  });
}

describe("vox say", () => {
  it("speaks the arguments as one text, tagged with the calling session", async () => {
    const res = await run(["say", "All", "done."]);

    expect(res).toEqual({ code: 0, stdout: "Sent to the voice agent.\n", stderr: "" });
    expect(events).toEqual([{ kind: "say", sessionId: "s-42", text: "All done." }]);
  });

  it("delivers characters the shell and form encoding treat specially, unchanged", async () => {
    const text = `It's done: 2 + 2 = 4 & "quoted" 100% ✓ $HOME \`x\``;
    const res = await run(["say", text]);

    expect(res.code).toBe(0);
    expect(events).toEqual([{ kind: "say", sessionId: "s-42", text }]);
  });

  it("reads the text from stdin when no arguments are given", async () => {
    const res = await run(["say"], { input: "Tests pass.\n" });

    expect(res.code).toBe(0);
    // The schema trims, so the trailing newline from stdin does not reach the voice agent.
    expect(events).toEqual([{ kind: "say", sessionId: "s-42", text: "Tests pass." }]);
  });

  it("sends no session id when Claude Code did not set one", async () => {
    await run(["say", "Hi."], { env: { CLAUDE_CODE_SESSION_ID: "" } });

    expect(events).toEqual([{ kind: "say", sessionId: null, text: "Hi." }]);
  });

  it("reports a rejected call on stderr with exit status 1", async () => {
    const res = await run(["say", "a".repeat(401)]);

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toMatch(/^voice bridge rejected the call \(400\): .*text/);
    expect(events).toEqual([]);
  });

  it("carries on with exit status 0 when no bridge is running", async () => {
    await server.close();
    const res = await run(["say", "Hi."]);

    expect(res).toEqual({ code: 0, stdout: "voice bridge is not running; start it with /voice\n", stderr: "" });
    server = await listen(new Router()); // afterEach closes something
  });

  it("is a usage error with no text", async () => {
    const res = await run(["say"]);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain("say needs the text to speak");
  });
});

describe("vox usage", () => {
  it("is a usage error for an unknown command", async () => {
    const res = await run(["shout", "hi"]);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain("unknown command: shout");
  });

  it("no longer accepts the retired present command", async () => {
    const res = await run(["present", "--title", "T", "--summary", "S", "--markdown", "x"]);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain("unknown command: present");
    expect(events).toEqual([]);
  });

  it("prints help listing every subcommand with exit status 0", async () => {
    const res = await run(["--help"]);

    expect(res.code).toBe(0);
    for (const usage of ["vox say <text...>", "vox start [options]", "vox probe [options] <text>", "vox mcp"]) {
      expect(res.stdout).toContain(usage);
    }
  });

  it("is a usage error with no command", async () => {
    const res = await run([]);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain("missing command");
  });
});

/**
 * Lays out an installed-looking package in a temp directory: a copy of `bin/vox`, and (when
 * `built`) `dist/cli.js` and `dist/mcp/voice-tools.js` as symlinks to the TypeScript sources.
 * Returns the `vox` on a separate PATH directory: a relative symlink to the copy, as
 * `ln -s` onto PATH or a package manager's bin shim would leave it.
 */
function installFixture({ built }: { built: boolean }): string {
  const root = mkdtempSync(join(tmpdir(), "agentvox-bin-"));
  const pkg = join(root, "lib", "agentvox");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  copyFileSync(SCRIPT, join(pkg, "bin", "vox"));
  chmodSync(join(pkg, "bin", "vox"), 0o755);
  if (built) {
    mkdirSync(join(pkg, "dist", "mcp"), { recursive: true });
    symlinkSync(join(SERVER_ROOT, "src", "cli.ts"), join(pkg, "dist", "cli.js"));
    symlinkSync(join(SERVER_ROOT, "src", "mcp", "voice-tools.ts"), join(pkg, "dist", "mcp", "voice-tools.js"));
  }
  mkdirSync(join(root, "bin"));
  const onPath = join(root, "bin", "vox");
  symlinkSync(join("..", "lib", "agentvox", "bin", "vox"), onPath);
  return onPath;
}

describe("vox node subcommands, reached through a PATH symlink", () => {
  it("vox start --help reaches the bridge CLI's own help", async () => {
    const res = await run(["start", "--help"], { command: installFixture({ built: true }), env: NODE_ENV_FOR_SOURCES });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`Agent Vox ${readPackageVersion()}`);
    expect(res.stdout).toContain("vox start [options]");
    expect(res.stdout).toContain("--session <name|id|pid>");
  });

  it("vox --version prints the package.json version", async () => {
    const res = await run(["--version"], { command: installFixture({ built: true }), env: NODE_ENV_FOR_SOURCES });

    expect(res).toEqual({ code: 0, stdout: `${readPackageVersion()}\n`, stderr: "" });
  });

  it("vox start passes its arguments to the bridge CLI, which rejects a stray one with the vox prefix", async () => {
    const res = await run(["start", "bogus"], { command: installFixture({ built: true }), env: NODE_ENV_FOR_SOURCES });

    expect(res.code).toBe(1);
    expect(res.stderr).toBe("vox: unexpected argument: bogus\n");
  });

  it("vox mcp serves the vox MCP server over stdio", async () => {
    const client = new Client({ name: "uat-host", version: "0.0.0" }, { capabilities: {} });
    await client.connect(
      new StdioClientTransport({
        command: installFixture({ built: true }),
        args: ["mcp"],
        cwd: SERVER_ROOT,
        env: { ...NODE_ENV_FOR_SOURCES, VOX_PORT: "1" },
        stderr: "pipe",
      }),
    );
    try {
      expect(client.getServerVersion()).toEqual({ name: "vox", version: readPackageVersion() });
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["say"]);
    } finally {
      await client.close();
    }
  });

  it.each([
    ["start", "dist/cli.js"],
    ["mcp", "dist/mcp/voice-tools.js"],
  ])("vox %s explains a missing build instead of failing obscurely", async (subcommand, entry) => {
    const res = await run([subcommand], { command: installFixture({ built: false }), env: { PATH: NODE_PATH } });

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(`/lib/agentvox/${entry} is missing; build the package first (pnpm build)`);
  });
});
