/**
 * Tests for interrupt capability detection and Escape delivery. All process interaction goes
 * through an injected command runner; no real keystroke is ever sent.
 *
 * @see https://man7.org/linux/man-pages/man1/tmux.1.html (list-panes -F formats, send-keys)
 * @see https://code.claude.com/docs/en/cross-session-messaging
 */
import { describe, expect, it } from "vitest";
import {
  detectInterruptCapability,
  parseAgtermSessionId,
  parsePpid,
  parseTmuxPanes,
  sendEscape,
} from "../../src/claude/interrupt.js";
import type { RunCommand } from "../../src/claude/run-command.js";

const AGTERM_ID = "DB28CC67-BC64-4AF5-B4FC-2FD9F5D1DB9A";

interface FakeMachine {
  readonly tmuxPanes?: string | Error;
  /** child pid -> parent pid */
  readonly parents?: Readonly<Record<number, number>>;
  readonly psEnv?: Readonly<Record<number, string>>;
  readonly agtermTree?: string | Error;
}

/** Builds a runner that answers like a machine described by `m`, recording each call. */
function fakeRunner(m: FakeMachine): { run: RunCommand; calls: string[][] } {
  const calls: string[][] = [];
  const run: RunCommand = (file, args) => {
    calls.push([file, ...args]);
    if (file === "tmux" && args[0] === "list-panes") {
      const out = m.tmuxPanes ?? new Error("spawn tmux ENOENT");
      return out instanceof Error ? Promise.reject(out) : Promise.resolve(out);
    }
    if (file === "ps" && args[0] === "-o") {
      const pid = Number(args[3]);
      const parent = m.parents?.[pid];
      return parent === undefined ? Promise.reject(new Error("no such process")) : Promise.resolve(`  ${String(parent)}\n`);
    }
    if (file === "ps" && args[0] === "eww") {
      return Promise.resolve(m.psEnv?.[Number(args.at(-1))] ?? "claude --flag\n");
    }
    if (file === "agtermctl" && args[0] === "tree") {
      const out = m.agtermTree ?? new Error("spawn agtermctl ENOENT");
      return out instanceof Error ? Promise.reject(out) : Promise.resolve(out);
    }
    return Promise.resolve("");
  };
  return { run, calls };
}

describe("parsers", () => {
  it("parses tmux pane listings and skips malformed lines", () => {
    const panes = parseTmuxPanes("%0 100\n%12 2048\ngarbage\n%x 5\n\n");
    expect([...panes.entries()]).toEqual([
      [100, "%0"],
      [2048, "%12"],
    ]);
  });

  it("parses ppid output with padding and rejects non-numeric output", () => {
    expect(parsePpid("  4242\n")).toBe(4242);
    expect(parsePpid("")).toBeNull();
    expect(parsePpid("abc")).toBeNull();
  });

  it("extracts AGTERM_SESSION_ID from ps eww output", () => {
    const out = `claude --resume x TERM=xterm AGTERM_SESSION_ID=${AGTERM_ID} HOME=/Users/m`;
    expect(parseAgtermSessionId(out)).toBe(AGTERM_ID);
    expect(parseAgtermSessionId("claude HOME=/Users/m")).toBeNull();
  });
});

describe("detectInterruptCapability", () => {
  it("finds the tmux pane by walking the process ancestry", async () => {
    // claude(500) -> zsh(400, pane shell) -> tmux server child chain
    const { run } = fakeRunner({ tmuxPanes: "%0 111\n%3 400\n", parents: { 500: 400, 400: 300, 300: 1 } });
    await expect(detectInterruptCapability(500, { runCommand: run })).resolves.toEqual({ kind: "tmux", paneId: "%3" });
  });

  it("matches when the process itself is the pane process", async () => {
    const { run } = fakeRunner({ tmuxPanes: "%7 500\n", parents: {} });
    await expect(detectInterruptCapability(500, { runCommand: run })).resolves.toEqual({ kind: "tmux", paneId: "%7" });
  });

  it("does not match tmux when no ancestor is a pane process", async () => {
    const { run } = fakeRunner({ tmuxPanes: "%0 111\n", parents: { 500: 400, 400: 1 } });
    await expect(detectInterruptCapability(500, { runCommand: run })).resolves.toEqual({ kind: "none" });
  });

  it("terminates on a cyclic process table", async () => {
    const { run } = fakeRunner({ tmuxPanes: "%0 111\n", parents: { 500: 400, 400: 500 } });
    await expect(detectInterruptCapability(500, { runCommand: run })).resolves.toEqual({ kind: "none" });
  });

  it("falls back to agterm using the session id in the process environment", async () => {
    const { run } = fakeRunner({
      psEnv: { 500: `claude AGTERM_SESSION_ID=${AGTERM_ID} X=1` },
      agtermTree: `{"ok":true,"result":{"tree":{"workspaces":[{"sessions":[{"id":"${AGTERM_ID}"}]}]}}}`,
    });
    await expect(detectInterruptCapability(500, { runCommand: run })).resolves.toEqual({
      kind: "agterm",
      sessionId: AGTERM_ID,
    });
  });

  it("uses the supplied env hint for agterm when the process table has none", async () => {
    const { run } = fakeRunner({ agtermTree: `{"id":"${AGTERM_ID}"}` });
    const cap = await detectInterruptCapability(500, { runCommand: run, env: { AGTERM_SESSION_ID: AGTERM_ID } });
    expect(cap).toEqual({ kind: "agterm", sessionId: AGTERM_ID });
  });

  it("rejects an agterm session id that agterm does not know", async () => {
    const { run } = fakeRunner({
      psEnv: { 500: `claude AGTERM_SESSION_ID=${AGTERM_ID}` },
      agtermTree: `{"id":"SOME-OTHER-ID"}`,
    });
    await expect(detectInterruptCapability(500, { runCommand: run })).resolves.toEqual({ kind: "none" });
  });

  it("returns none and never throws when every command fails", async () => {
    const run: RunCommand = () => Promise.reject(new Error("boom"));
    await expect(detectInterruptCapability(500, { runCommand: run })).resolves.toEqual({ kind: "none" });
  });
});

describe("sendEscape", () => {
  it("sends the tmux Escape key to the pane", async () => {
    const { run, calls } = fakeRunner({});
    await expect(sendEscape({ kind: "tmux", paneId: "%3" }, { runCommand: run })).resolves.toBe(true);
    expect(calls).toEqual([["tmux", "send-keys", "-t", "%3", "Escape"]]);
  });

  it("types a literal ESC character into the agterm session", async () => {
    const { run, calls } = fakeRunner({});
    await expect(sendEscape({ kind: "agterm", sessionId: AGTERM_ID }, { runCommand: run })).resolves.toBe(true);
    expect(calls).toEqual([["agtermctl", "session", "type", "--target", AGTERM_ID, "\u001b"]]);
  });

  it("returns false without running anything when there is no capability", async () => {
    const { run, calls } = fakeRunner({});
    await expect(sendEscape({ kind: "none" }, { runCommand: run })).resolves.toBe(false);
    expect(calls).toEqual([]);
  });

  it("returns false when the command fails", async () => {
    const run: RunCommand = () => Promise.reject(new Error("can't find pane"));
    await expect(sendEscape({ kind: "tmux", paneId: "%9" }, { runCommand: run })).resolves.toBe(false);
  });
});
