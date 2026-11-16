/**
 * Tests for `claude agents --json` parsing, selector resolution and `/voice` env binding.
 * The fixtures mirror the shape observed from `claude agents --json` on a real machine.
 *
 * @see https://code.claude.com/docs/en/agent-view
 * @see https://code.claude.com/docs/en/cross-session-messaging
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  boundSessionFromEnv,
  listClaudeSessions,
  parseClaudeAgents,
  pidFromSocketPath,
  resolveSession,
  SessionResolutionError,
} from "../../src/claude/sessions.js";
import type { RunCommand } from "../../src/claude/run-command.js";
import type { InterruptCapability } from "../../src/claude/bound-session.js";

const FIXTURE = [
  {
    id: "c07b3d52",
    cwd: "/work/docs",
    kind: "background",
    startedAt: 1790806481706,
    sessionId: "c07b3d52-4c2e-486d-b39c-febb80dacd7f",
    name: "docs-reconciliation",
    state: "blocked",
    futureField: { nested: true },
  },
  {
    pid: 28593,
    cwd: "/work/liquideck",
    kind: "interactive",
    startedAt: 1793376774719,
    sessionId: "df364351-aab2-4a8b-8e71-b6cf09d5c937",
    name: "LiquiDeck PM",
    status: "idle",
  },
  {
    pid: 28925,
    cwd: "/work/homelab",
    kind: "interactive",
    startedAt: 1793376776888,
    sessionId: "53ee8b55-65ba-4341-893c-7b3e2bb13ed5",
    name: "Studio lamps",
    status: "busy",
  },
  {
    pid: 29091,
    cwd: "/work/liquideck/.claude/worktrees/probe",
    kind: "interactive",
    startedAt: 1793376778816,
    sessionId: "df3aaaaa-0000-4000-8000-000000000001",
    name: "LiquiDeck probe",
    status: "idle",
  },
];

const FIXTURE_JSON = JSON.stringify(FIXTURE);
const runFixture: RunCommand = () => Promise.resolve(FIXTURE_JSON);
const detectNone = (): Promise<InterruptCapability> => Promise.resolve({ kind: "none" });

let socketDir: string;

beforeEach(async () => {
  socketDir = await mkdtemp(join(tmpdir(), "vc-sessions-"));
  for (const pid of [28593, 28925, 29091]) await writeFile(join(socketDir, `${String(pid)}.sock`), "");
});

afterEach(async () => {
  await rm(socketDir, { recursive: true, force: true });
});

function resolve(selector: string | undefined, cwd = "/nowhere") {
  return resolveSession(selector, { cwd, socketDir, runCommand: runFixture, detectInterrupt: detectNone });
}

describe("parseClaudeAgents", () => {
  it("models interactive and background entries as a discriminated union", () => {
    const agents = parseClaudeAgents(FIXTURE_JSON);
    expect(agents).toHaveLength(4);
    expect(agents[0]).toEqual({
      kind: "background",
      id: "c07b3d52",
      cwd: "/work/docs",
      startedAt: 1790806481706,
      sessionId: "c07b3d52-4c2e-486d-b39c-febb80dacd7f",
      name: "docs-reconciliation",
      state: "blocked",
    });
    expect(agents[1]).toEqual({
      kind: "interactive",
      pid: 28593,
      cwd: "/work/liquideck",
      startedAt: 1793376774719,
      sessionId: "df364351-aab2-4a8b-8e71-b6cf09d5c937",
      name: "LiquiDeck PM",
      status: "idle",
    });
  });

  it("skips malformed entries and unknown kinds instead of failing", () => {
    const json = JSON.stringify([
      "nope",
      null,
      { kind: "interactive", cwd: "/a", sessionId: "s" },
      { kind: "background", cwd: "/a", sessionId: "s" },
      { kind: "teleported", cwd: "/a", sessionId: "s", pid: 1 },
      { kind: "interactive", pid: 7, cwd: "/ok", sessionId: "good" },
    ]);
    const agents = parseClaudeAgents(json);
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ kind: "interactive", pid: 7, name: null, status: null });
  });

  it("rejects output that is not a JSON array", () => {
    expect(() => parseClaudeAgents('{"agents":[]}')).toThrow("JSON array");
    expect(() => parseClaudeAgents("not json")).toThrow();
  });
});

describe("listClaudeSessions", () => {
  it.each(["not json", '{"agents":[]}', '"text"', "null", ""])(
    "reports an unavailable listing for unusable output %j",
    async (output) => {
      const error: unknown = await listClaudeSessions(() => Promise.resolve(output)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SessionResolutionError);
      expect((error as Error).message).toBe("Could not list Claude Code sessions here. Session listing may be turned off in this environment.");
    },
  );

  it("runs `claude agents --json`", async () => {
    const calls: string[][] = [];
    const run: RunCommand = (file, args) => {
      calls.push([file, ...args]);
      return Promise.resolve("[]");
    };
    await expect(listClaudeSessions(run)).resolves.toEqual([]);
    expect(calls).toEqual([["claude", "agents", "--json"]]);
  });

  it("reports a failed listing with the same plain unavailable message as unusable output", async () => {
    const run: RunCommand = () => Promise.reject(new Error("spawn claude ENOENT"));
    await expect(listClaudeSessions(run)).rejects.toThrow("Could not list Claude Code sessions here. Session listing may be turned off in this environment.");
  });
});

describe("resolveSession with a selector", () => {
  it("matches an exact sessionId", async () => {
    const s = await resolve("53ee8b55-65ba-4341-893c-7b3e2bb13ed5");
    expect(s.socketPath).toBe(join(socketDir, "28925.sock"));
    expect(s.sessionId).toBe("53ee8b55-65ba-4341-893c-7b3e2bb13ed5");
  });

  it("matches a sessionId prefix of at least 6 characters", async () => {
    expect((await resolve("df3643")).socketPath).toBe(join(socketDir, "28593.sock"));
  });

  it("does not treat a prefix shorter than 6 characters as a sessionId prefix", async () => {
    await expect(resolve("53ee8")).rejects.toThrow(SessionResolutionError);
  });

  it("matches a numeric pid", async () => {
    expect((await resolve("28925")).label).toBe("Studio lamps");
  });

  it("matches an exact name case-insensitively, preferring it over substring matches", async () => {
    // "liquideck pm" is also a substring-free exact match; "LiquiDeck probe" must not interfere.
    expect((await resolve("liquideck pm")).socketPath).toBe(join(socketDir, "28593.sock"));
  });

  it("matches a unique case-insensitive name substring", async () => {
    expect((await resolve("LAMPS")).socketPath).toBe(join(socketDir, "28925.sock"));
  });

  it("fills in BoundSession fields: label, cwd, null token, injected interrupt", async () => {
    const interrupt: InterruptCapability = { kind: "tmux", paneId: "%2" };
    const s = await resolveSession("Studio", {
      cwd: "/x",
      socketDir,
      runCommand: runFixture,
      detectInterrupt: (pid) => {
        expect(pid).toBe(28925);
        return Promise.resolve(interrupt);
      },
    });
    expect(s).toEqual({
      sessionId: "53ee8b55-65ba-4341-893c-7b3e2bb13ed5",
      socketPath: join(socketDir, "28925.sock"),
      token: null,
      label: "Studio lamps",
      cwd: "/work/homelab",
      interrupt,
    });
  });

  it("reports an ambiguous substring with name, cwd and pid of each candidate", async () => {
    const error = await resolve("liquideck").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionResolutionError);
    const message = (error as Error).message;
    expect(message).toContain("matches 2 sessions");
    expect(message).toContain("LiquiDeck PM  cwd=/work/liquideck  pid=28593");
    expect(message).toContain("LiquiDeck probe  cwd=/work/liquideck/.claude/worktrees/probe  pid=29091");
  });

  it("lists available sessions when nothing matches, excluding background ones", async () => {
    const message = await resolve("zzz-none").then(
      () => "",
      (e: unknown) => (e as Error).message,
    );
    expect(message).toContain('No interactive Claude Code session matches "zzz-none"');
    expect(message).toContain("Studio lamps");
    expect(message).not.toContain("docs-reconciliation");
  });

  it("never resolves a background session", async () => {
    await expect(resolve("docs-reconciliation")).rejects.toThrow(/No interactive/);
    await expect(resolve("c07b3d52")).rejects.toThrow(/No interactive/);
  });

  it("fails clearly when the inbox socket is missing", async () => {
    await rm(join(socketDir, "28925.sock"));
    await expect(resolve("28925")).rejects.toThrow(`Inbox socket not found at ${join(socketDir, "28925.sock")}`);
  });
});

describe("resolveSession without a selector", () => {
  it("picks the single session whose cwd equals the caller's cwd", async () => {
    expect((await resolve(undefined, "/work/homelab")).label).toBe("Studio lamps");
  });

  it("treats a blank selector like no selector", async () => {
    expect((await resolve("  ", "/work/homelab")).label).toBe("Studio lamps");
  });

  it("falls back to a session whose cwd is a parent of the caller's cwd", async () => {
    expect((await resolve(undefined, "/work/homelab/packages/app")).label).toBe("Studio lamps");
  });

  it("prefers an exact cwd match over parent-directory matches", async () => {
    const s = await resolve(undefined, "/work/liquideck/.claude/worktrees/probe");
    expect(s.label).toBe("LiquiDeck probe");
  });

  it("does not treat a sibling directory with a shared prefix as a parent", async () => {
    await expect(resolve(undefined, "/work/homelab-other")).rejects.toThrow(/No Claude Code session found/);
  });

  it("errors with the session list when none matches the cwd", async () => {
    const message = await resolve(undefined, "/elsewhere").then(
      () => "",
      (e: unknown) => (e as Error).message,
    );
    expect(message).toContain("No Claude Code session found for /elsewhere");
    expect(message).toContain("LiquiDeck PM  cwd=/work/liquideck  pid=28593");
  });

  it("errors listing candidates when several sessions share the cwd", async () => {
    const dup = JSON.stringify([
      { kind: "interactive", pid: 28593, cwd: "/same", sessionId: "aaaaaaaa", name: "one" },
      { kind: "interactive", pid: 28925, cwd: "/same", sessionId: "bbbbbbbb", name: "two" },
    ]);
    const message = await resolveSession(undefined, {
      cwd: "/same",
      socketDir,
      runCommand: () => Promise.resolve(dup),
      detectInterrupt: detectNone,
    }).then(
      () => "",
      (e: unknown) => (e as Error).message,
    );
    expect(message).toContain("2 Claude Code sessions are running in /same");
    expect(message).toContain("one  cwd=/same  pid=28593");
    expect(message).toContain("two  cwd=/same  pid=28925");
  });

  // Bug: sessions found in parent directories were described as running "in" the caller's cwd.
  it("says the sessions run above the caller's cwd when only parent directories match", async () => {
    const parents = JSON.stringify([
      { kind: "interactive", pid: 28593, cwd: "/repo", sessionId: "aaaaaaaa", name: "lead" },
      { kind: "interactive", pid: 28925, cwd: "/repo/wt", sessionId: "bbbbbbbb", name: "worker" },
    ]);
    const message = await resolveSession(undefined, {
      cwd: "/repo/wt/deep",
      socketDir,
      runCommand: () => Promise.resolve(parents),
      detectInterrupt: detectNone,
    }).then(
      () => "",
      (e: unknown) => (e as Error).message,
    );
    expect(message).toContain("2 Claude Code sessions are running in or above /repo/wt/deep");
  });
});

/**
 * With no interactive session at all, a user who ran `vox start` by hand needs the way forward
 * (start Claude Code, then `/agentvox:vox` in it), not a flag they cannot satisfy or an empty list.
 */
describe("resolveSession when no interactive session is running", () => {
  const none = (selector: string | undefined) =>
    resolveSession(selector, {
      cwd: "/work/project",
      socketDir,
      runCommand: () => Promise.resolve("[]"),
      detectInterrupt: detectNone,
    }).then(
      () => "",
      (e: unknown) => (e as Error).message,
    );

  // Bug: the only hint was "pass --session <name|id|pid>", which cannot work with no session.
  it("tells the user to start Claude Code and run /agentvox:vox there", async () => {
    const message = await none(undefined);
    expect(message).toContain("No interactive Claude Code sessions are running.");
    expect(message).toContain("/agentvox:vox");
  });

  // Bug: a selector that matched nothing printed "Available sessions:" followed by nothing.
  it("prints no empty session list for an unmatched selector", async () => {
    const message = await none("nosuch");
    expect(message).toContain('No interactive Claude Code session matches "nosuch"');
    expect(message).not.toContain("Available sessions:");
    expect(message).toContain("No interactive Claude Code sessions are running.");
    expect(message).toContain("/agentvox:vox");
  });
});

describe("pidFromSocketPath", () => {
  it("extracts the pid from the socket filename", () => {
    expect(pidFromSocketPath("/tmp/cc-socks/28593.sock")).toBe(28593);
  });

  it("returns null for names that do not end in <pid>.sock", () => {
    expect(pidFromSocketPath("/tmp/custom/inbox.sock")).toBeNull();
  });

  it.each(["0.sock", "-1.sock", "inbox.sock"])("does not treat %s as a process id", (name) => {
    expect(pidFromSocketPath(`/tmp/custom/${name}`)).toBeNull();
  });

  it("retains numeric-suffix detection on custom names", () => {
    expect(pidFromSocketPath("/tmp/custom/inbox4242.sock")).toBe(4242);
  });
});

describe("boundSessionFromEnv", () => {
  it("builds a session from the messaging env with token and detected interrupt", async () => {
    const interrupt: InterruptCapability = { kind: "agterm", sessionId: "A-B" };
    const env = {
      CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/28925.sock",
      CLAUDE_CODE_MESSAGING_TOKEN: "tok-123",
    };
    const seen: number[] = [];
    const s = await boundSessionFromEnv(env, {
      runCommand: runFixture,
      detectInterrupt: (pid) => {
        seen.push(pid);
        return Promise.resolve(interrupt);
      },
    });
    expect(seen).toEqual([28925]);
    expect(s).toEqual({
      sessionId: "53ee8b55-65ba-4341-893c-7b3e2bb13ed5",
      socketPath: "/tmp/cc-socks/28925.sock",
      token: "tok-123",
      label: "Studio lamps",
      cwd: "/work/homelab",
      interrupt,
    });
  });

  it("prefers explicit sessionId and cwd and skips the lookup", async () => {
    const run: RunCommand = () => Promise.reject(new Error("must not be called"));
    const s = await boundSessionFromEnv(
      { CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/1234.sock" },
      { sessionId: "explicit-id", cwd: "/some/project", runCommand: run, detectInterrupt: detectNone },
    );
    expect(s).toMatchObject({ sessionId: "explicit-id", cwd: "/some/project", label: "project", token: null });
  });

  it("still binds (with null session id) when the agents lookup fails", async () => {
    const run: RunCommand = () => Promise.reject(new Error("claude missing"));
    const s = await boundSessionFromEnv(
      { CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/1234.sock" },
      { runCommand: run, detectInterrupt: detectNone },
    );
    expect(s).toMatchObject({ sessionId: null, cwd: null, label: "Claude Code" });
  });

  it("uses interrupt none when the socket name carries no pid", async () => {
    const s = await boundSessionFromEnv(
      { CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/custom/inbox.sock" },
      {
        runCommand: runFixture,
        detectInterrupt: () => Promise.reject(new Error("must not be called")),
      },
    );
    expect(s.interrupt).toEqual({ kind: "none" });
  });

  it("treats an empty token as absent", async () => {
    const s = await boundSessionFromEnv(
      { CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/28925.sock", CLAUDE_CODE_MESSAGING_TOKEN: "" },
      { runCommand: runFixture, detectInterrupt: detectNone },
    );
    expect(s.token).toBeNull();
  });

  it("requires CLAUDE_CODE_MESSAGING_SOCKET", async () => {
    await expect(boundSessionFromEnv({}, { runCommand: runFixture })).rejects.toThrow(
      /CLAUDE_CODE_MESSAGING_SOCKET is not set/,
    );
    await expect(boundSessionFromEnv({ CLAUDE_CODE_MESSAGING_SOCKET: "" })).rejects.toThrow(SessionResolutionError);
  });
});
