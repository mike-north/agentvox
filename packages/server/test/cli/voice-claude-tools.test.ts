/**
 * UAT for the `voice-claude-tools` shell command: the real script runs as a subprocess, as
 * Claude's Bash tool would run it, against the real `/api/*` routes with fake dependencies. It
 * checks what reaches the bridge (field decoding, the session tag) and what Claude sees (stdout,
 * stderr, exit status).
 *
 * @see https://curl.se/docs/manpage.html#--data-urlencode
 * @see https://url.spec.whatwg.org/#application/x-www-form-urlencoded
 * @see https://code.claude.com/docs/en/env-vars (CLAUDE_CODE_SESSION_ID)
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ClaudeEvent, ServerStatus } from "../../src/core/contracts.js";
import { registerApiRoutes } from "../../src/http/api.js";
import { Router } from "../../src/http/router.js";
import { listen, type RunningServer } from "../http/helpers.js";

const SCRIPT = fileURLToPath(new URL("../../bin/voice-claude-tools", import.meta.url));
const FIXED_NOW = new Date("2024-01-15T10:30:00.000Z");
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
    now: () => FIXED_NOW,
  });
  server = await listen(router);
  port = Number(new URL(server.baseUrl).port);
});

afterEach(async () => {
  await server.close();
});

/** Runs the script asynchronously (the bridge lives in this process) with an optional stdin. */
function run(args: readonly string[], opts: { input?: string; env?: Record<string, string> } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(SCRIPT, args, {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        VOICE_CLAUDE_PORT: String(port),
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

describe("voice-claude-tools say", () => {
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

describe("voice-claude-tools present", () => {
  it("shows markdown from a file and a Mermaid diagram from stdin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vct-"));
    const file = join(dir, "board.md");
    writeFileSync(file, "# Plan\n\n- parse & check\n- ship 100%\n");
    const res = await run(
      ["present", "--title", "Plan", "--summary", "Two steps.", "--markdown-file", file, "--mermaid-file", "-"],
      { input: "graph LR; A-->B" },
    );

    expect(res).toEqual({ code: 0, stdout: "Shown on the whiteboard.\n", stderr: "" });
    expect(events).toEqual([
      {
        kind: "present",
        sessionId: "s-42",
        board: {
          title: "Plan",
          summary: "Two steps.",
          markdown: "# Plan\n\n- parse & check\n- ship 100%\n",
          mermaid: "graph LR; A-->B",
          updatedAt: FIXED_NOW.toISOString(),
        },
      },
    ]);
  });

  it("accepts inline content", async () => {
    const res = await run(["present", "--title", "T", "--summary", "S", "--markdown", "**bold** & more"]);

    expect(res.code).toBe(0);
    expect(events).toMatchObject([{ kind: "present", board: { markdown: "**bold** & more", mermaid: null } }]);
  });

  it.each([
    ["no title", ["present", "--summary", "S", "--markdown", "x"], "present needs --title"],
    ["no summary", ["present", "--title", "T", "--markdown", "x"], "present needs --summary"],
    ["no content", ["present", "--title", "T", "--summary", "S"], "present needs --markdown"],
    ["an unreadable file", ["present", "--title", "T", "--summary", "S", "--markdown-file", "/nonexistent/x.md"], "cannot read"],
    ["an unknown option", ["present", "--title", "T", "--colour", "red"], "unknown option"],
  ])("is a usage error with %s", async (_name, args, message) => {
    const res = await run(args);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain(message);
    expect(events).toEqual([]);
  });
});

describe("voice-claude-tools usage", () => {
  it("is a usage error for an unknown command", async () => {
    const res = await run(["shout", "hi"]);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain("unknown command: shout");
  });

  it("prints help with exit status 0", async () => {
    const res = await run(["--help"]);

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("voice-claude-tools say <text...>");
  });
});
