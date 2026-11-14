/**
 * `scripts/bridge-hook.sh`, the one place the plugin's Claude Code hooks reach the bridge, against
 * a fake bridge on an OS-assigned port (never the bridge's own port). A hook must pass the bridge's
 * JSON answer to Claude Code unchanged, so a PermissionRequest decision arrives, and must say
 * nothing otherwise: an error status, an answer that is not a JSON object, or no bridge at all.
 * Anything else it printed would show as a hook error or be read as context for the model.
 *
 * Two layers: the script run directly with a hook payload on standard input, and the real
 * `claude` CLI (headless, no credentials, no model call; see `testing/hook-harness.ts`) reading
 * the script's output as the engine does for the prompt hook.
 *
 * @see https://code.claude.com/docs/en/hooks (command hooks: JSON on stdout with exit 0 is parsed
 *   as the hook's output; PermissionRequest decisions use `hookSpecificOutput.decision`)
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { firstPromptHookResponse, pluginCopyFor, unusedPort } from "./testing/hook-harness";

interface Seen {
  readonly path: string;
  readonly contentType: string | undefined;
  readonly body: string;
}

/** What the fake bridge answers next: a status and the exact body text. */
let answer: { status: number; body: string; delayMs?: number };
let seen: Seen[];
let server: Server;
let socketServer: Server;
let home: string;
let port: number;
const dirs: string[] = [];

/** The decision a PermissionRequest hook answers with, as the bridge's route writes it. */
const ALLOW = '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}';

beforeEach(async () => {
  answer = { status: 200, body: "{}" };
  seen = [];
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", contentType: req.headers["content-type"], body });
      const reply = (): void => {
        res.writeHead(answer.status, { "content-type": "application/json" });
        res.end(answer.body);
      };
      if (answer.delayMs === undefined) reply();
      else setTimeout(reply, answer.delayMs);
    });
  };
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  home = mkdtempSync(join(tmpdir(), "vox-hook-home-"));
  dirs.push(home);
  const runDir = join(home, ".agentvox", "run");
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  socketServer = createServer(handle);
  await new Promise<void>((resolve) => socketServer.listen(join(runDir, `${String(port)}.sock`), resolve));
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => socketServer.close(() => resolve()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Ran {
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number | null;
  /** The error code the payload write met, if any; EPIPE means the script exited without reading. */
  readonly stdinError: string | undefined;
}

/**
 * Runs the script for `hook` with `payload` on stdin against a bridge on `toPort`. A write error on
 * stdin is recorded, not thrown: a script that exits early closes the pipe, which is what the
 * "reads all of its input" tests look for.
 */
async function runHook(
  toPort: number,
  hook: string,
  payload: string,
  seconds = 5,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Ran> {
  const copy = pluginCopyFor(toPort);
  dirs.push(copy.root);
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/bash", [copy.script, hook, String(seconds)], { env: { ...env, HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let stdinError: string | undefined;
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.stdin.on("error", (err: NodeJS.ErrnoException) => (stdinError ??= err.code));
    child.once("error", reject);
    child.once("close", (status) => resolve({ stdout, stderr, status, stdinError }));
    child.stdin.end(payload);
  });
}

/** Larger than any pipe buffer, so a script that exits before reading is certain to break the pipe. */
const LARGE_PAYLOAD = `{"tool_response":"${"x".repeat(2_000_000)}"}`;

describe("bridge-hook.sh with a bridge answering", () => {
  it("posts the payload unchanged to the hook's endpoint as JSON", async () => {
    const payload = '{"session_id":"s1","tool_name":"Bash","tool_input":{"command":"echo \'q\' \\"d\\" $HOME"}}';
    await runHook(port, "post-tool-use", payload);

    expect(seen).toEqual([{ path: "/hooks/post-tool-use", contentType: "application/json", body: payload }]);
  });

  it("hands a PermissionRequest decision to the caller byte for byte", async () => {
    answer = { status: 200, body: ALLOW };

    const ran = await runHook(port, "permission-request", '{"session_id":"s1","tool_name":"Bash"}');

    expect(ran).toEqual({ stdout: ALLOW, stderr: "", status: 0, stdinError: undefined });
    expect(seen.map((s) => s.path)).toEqual(["/hooks/permission-request"]);
  });

  it("holds for a slow decision up to its bound, then goes silent", async () => {
    answer = { status: 200, body: ALLOW, delayMs: 1500 };

    const waited = await runHook(port, "permission-request", "{}", 5);
    const cutOff = await runHook(port, "permission-request", "{}", 1);

    expect(waited.stdout).toBe(ALLOW);
    expect(cutOff).toMatchObject({ stdout: "", stderr: "", status: 0 });
  });

  it.each([
    ["a 500 with a JSON error body", 500, '{"error":"boom"}'],
    ["a 404", 404, '{"error":"no such route"}'],
    ["a 200 that is not JSON", 200, "<html>proxy login</html>"],
    ["a 200 with a JSON array", 200, "[1,2]"],
    ["a 200 with an empty body", 200, ""],
    ["a 200 that opens a brace but is not JSON", 200, "{not json"],
    ["a 200 with two JSON lines", 200, "{}\n{}"],
  ])("stays silent on %s", async (_name, status, body) => {
    answer = { status, body };

    const ran = await runHook(port, "user-prompt-submit", '{"prompt":"hi"}');

    expect(ran).toMatchObject({ stdout: "", stderr: "", status: 0 });
  });
});

describe("bridge-hook.sh with no bridge", () => {
  it("prints nothing and exits 0", async () => {
    const ran = await runHook(await unusedPort(), "stop", "{}");

    expect(ran).toMatchObject({ stdout: "", stderr: "", status: 0 });
  });

  it("exits 0 without a hook name", async () => {
    const ran = await runHook(port, "", "{}");

    expect(ran).toMatchObject({ stdout: "", stderr: "", status: 0 });
    expect(seen).toEqual([]);
  });
});

/**
 * Bug: the script exited before reading standard input when it had no hook name (and when `curl`
 * could not run), so a payload bigger than the pipe's buffer was written into a closed pipe and
 * the writer got EPIPE. The vitest run then failed on an unhandled write error.
 */
describe("bridge-hook.sh reads all of its input before any exit", () => {
  it("with no hook name (bug: EPIPE writing a large payload)", async () => {
    const ran = await runHook(port, "", LARGE_PAYLOAD);

    expect(ran).toMatchObject({ stdout: "", stderr: "", status: 0, stdinError: undefined });
  });

  it("with no curl to run (bug: EPIPE writing a large payload)", async () => {
    const bin = mkdtempSync(join(tmpdir(), "vox-nocurl-"));
    dirs.push(bin);
    symlinkSync("/bin/cat", join(bin, "cat"));

    const ran = await runHook(port, "stop", LARGE_PAYLOAD, 5, { PATH: bin });

    expect(ran).toMatchObject({ stdout: "", stderr: "", status: 0, stdinError: undefined });
    expect(seen).toEqual([]);
  });

  it("with no bridge", async () => {
    const ran = await runHook(await unusedPort(), "stop", LARGE_PAYLOAD);

    expect(ran).toMatchObject({ stdout: "", stderr: "", status: 0, stdinError: undefined });
  });
});

describe("the engine reading bridge-hook.sh's output", () => {
  it("receives the bridge's JSON answer from the prompt hook as a success", async () => {
    answer = { status: 200, body: '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"from the bridge"}}' };
    const copy = pluginCopyFor(port);
    dirs.push(copy.root);

    const response = await firstPromptHookResponse(copy, undefined, home);

    expect(response.outcome).toBe("success");
    expect(JSON.parse(response.stdout ?? "")).toEqual(JSON.parse(answer.body));
    expect(seen.map((s) => s.path)).toContain("/hooks/user-prompt-submit");
  }, 90_000);

  /**
   * Claude Code's sandbox confines its Bash tool, not hooks, so a user with `sandbox.enabled` (even
   * with no allowed domains and local port binding off) must still have the hooks reach the bridge.
   * The prompt hook runs before any model call, so this needs no credentials; the permission and
   * stop hooks went through the same script in the sandboxed runs recorded when this was checked
   * (Claude Code 2.1.322, macOS Seatbelt).
   */
  it("still receives the bridge's answer with Claude Code's sandbox on, network closed", async () => {
    answer = { status: 200, body: '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"from the bridge"}}' };
    const copy = pluginCopyFor(port);
    dirs.push(copy.root);

    const response = await firstPromptHookResponse(copy, {
      sandbox: {
        enabled: true,
        allowUnsandboxedCommands: false,
        network: { allowedDomains: [], allowLocalBinding: false },
      },
    }, home);

    expect(response.outcome).toBe("success");
    expect(JSON.parse(response.stdout ?? "")).toEqual(JSON.parse(answer.body));
    expect(seen.map((s) => s.path)).toContain("/hooks/user-prompt-submit");
  }, 90_000);

  it("shows nothing for a bridge that answers 500", async () => {
    answer = { status: 500, body: '{"error":"boom"}' };
    const copy = pluginCopyFor(port);
    dirs.push(copy.root);

    const response = await firstPromptHookResponse(copy, undefined, home);

    expect(response.outcome).toBe("success");
    expect(response.stdout ?? "").toBe("");
    expect(response.stderr ?? "").toBe("");
  }, 90_000);
});
