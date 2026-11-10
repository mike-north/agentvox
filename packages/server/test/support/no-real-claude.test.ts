/**
 * Tests for the guard that keeps the real `claude` CLI out of the server's tests
 * (`test/support/no-real-claude.ts`): `claude` on a test's `PATH` is the guard, in process and in
 * subprocesses; a call through the bridge's own command path is refused and recorded; and a
 * recorded call is what fails a test file.
 */
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { listClaudeSessions } from "../../src/claude/sessions.js";
import { execRunCommand } from "../../src/claude/run-command.js";
import { CLAUDE_GUARD_DIR, assertNoClaudeCalls, takeClaudeCalls } from "./no-real-claude.js";

describe("the claude guard", () => {
  it("is the claude a test's subprocess finds first on PATH", () => {
    const found = execFileSync("/bin/sh", ["-c", "command -v claude"], { encoding: "utf8" }).trim();
    expect(dirname(found)).toBe(CLAUDE_GUARD_DIR);
  });

  it("refuses the bridge's session lookup and records it, so the real claude never runs", async () => {
    await expect(listClaudeSessions(execRunCommand)).rejects.toThrow("claude agents --json` failed");
    expect(takeClaudeCalls()).toEqual(["agents --json"]);
  });

  it("fails a test file that ran claude, naming the call", async () => {
    await execRunCommand("claude", ["--version"]).catch(() => undefined);
    expect(() => {
      assertNoClaudeCalls();
    }).toThrow("A test ran the claude CLI (claude --version)");
    // The failing check took the call, so this file still passes.
    expect(takeClaudeCalls()).toEqual([]);
  });

  it("passes a test file that ran nothing", () => {
    expect(() => {
      assertNoClaudeCalls();
    }).not.toThrow();
  });
});
