/**
 * Tests for the guard that keeps the real `claude` CLI out of the server's tests
 * (`test/support/no-real-claude.ts`): `claude` on a test's `PATH` is the guard, in process and in
 * subprocesses; a call through the bridge's own command path is refused and recorded; and a
 * recorded call is what fails a test file.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { listClaudeSessions } from "../../src/claude/sessions.js";
import { execRunCommand } from "../../src/claude/run-command.js";
import { CLAUDE_GUARD_DIR, assertNoClaudeCalls, guardedPath, takeClaudeCalls } from "./no-real-claude.js";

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

  // CI installs Claude Code beside node, so a subprocess whose PATH is `dirname(node):/usr/bin:/bin`
  // finds the real claude there. A recording stand-in sits in that directory here.
  describe("a subprocess with a hand-built PATH", () => {
    function installRecordingClaude(): { nodeDir: string; recorded: string } {
      const nodeDir = mkdtempSync(join(tmpdir(), "vox-fake-node-dir-"));
      const recorded = join(nodeDir, "recorded");
      writeFileSync(join(nodeDir, "claude"), `#!/bin/sh\necho "$*" >> '${recorded}'\n`, { mode: 0o755 });
      return { nodeDir, recorded };
    }
    const callClaude = (path: string): void => {
      execFileSync("/bin/sh", ["-c", "claude agents --json || true"], { env: { PATH: path }, stdio: "ignore" });
    };

    it("reaches the claude beside node when its PATH is not guarded (the hole)", () => {
      const { nodeDir, recorded } = installRecordingClaude();
      callClaude(`${nodeDir}:/usr/bin:/bin`);
      expect(readFileSync(recorded, "utf8")).toBe("agents --json\n");
    });

    it("reaches only the guard when its PATH goes through guardedPath", () => {
      const { nodeDir, recorded } = installRecordingClaude();
      callClaude(guardedPath(`${nodeDir}:/usr/bin:/bin`));
      expect(existsSync(recorded)).toBe(false);
      expect(takeClaudeCalls()).toEqual(["agents --json"]);
    });
  });

  it("keeps refusing after the file's tests: the guard script is not removed", () => {
    expect(existsSync(join(CLAUDE_GUARD_DIR, "claude"))).toBe(true);
  });

  it("lets `claude plugin test` through only to a caller that opts in", () => {
    // Without the opt-in the call is refused and recorded, whatever claude is installed.
    execFileSync("/bin/sh", ["-c", "claude plugin test /nonexistent || true"], { stdio: "ignore" });
    expect(takeClaudeCalls()).toEqual(["plugin test /nonexistent"]);
  });
});
