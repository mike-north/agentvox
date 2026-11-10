/**
 * The checks the call loop makes on every run: no reply token reaches the voice model, the
 * microphone carried the request's file rather than Chrome's own tone, and which `say` path
 * answered, read from the bridge's `request.tool-used` events.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { describe, expect, it } from "vitest";
import { replyTokensIn, sayPathsUsed, speechFollowedSilence } from "../../e2e/harness/run-checks.js";
import type { LoggedEvent } from "../../src/observability/events.js";

describe("reply tokens reaching the voice model", () => {
  it("finds a token in any message, naming where and how long, never the token", () => {
    const found = replyTokensIn(['{"type":"session.commentary.append","content":"ok"}', '{"content":"use vrt_abc-DEF_123 to answer"}']);
    expect(found).toEqual(["message 1: vrt_… (15 chars)"]);
    expect(found.join()).not.toContain("abc");
  });

  it("finds none in clean messages", () => {
    expect(replyTokensIn(["hello", '{"instructions":"be brief"}'])).toEqual([]);
  });
});

describe("the request's speech", () => {
  it("counts as the file's when it follows the leading silence", () => {
    expect(speechFollowedSilence({ firstPacketMs: 1000, firstVoicedMs: 13_100 })).toBe(true);
  });

  it("does not count when sound starts at once, as Chrome's fallback tone does", () => {
    expect(speechFollowedSilence({ firstPacketMs: 1000, firstVoicedMs: 1040 })).toBe(false);
  });

  it("does not count when nothing voiced arrived", () => {
    expect(speechFollowedSilence({ firstPacketMs: 1000, firstVoicedMs: null })).toBe(false);
  });
});

function toolUsed(request: string, summary: string): LoggedEvent {
  return { v: 1, ts: "2026-11-10T10:00:00.000Z", seq: 0, run: "r", level: "info", src: "router", kind: "request.tool-used", msg: `Claude ${summary}`, request, data: { summary } } as unknown as LoggedEvent;
}

describe("which say path answered", () => {
  it("reads the MCP tool from its summary", () => {
    expect(sayPathsUsed([toolUsed("r1", "ran `git branch --show-current`"), toolUsed("r1", "used vox say")], "r1")).toEqual(["mcp"]);
  });

  it("reads vox say on the command line from a Bash summary", () => {
    expect(sayPathsUsed([toolUsed("r1", 'ran `vox say "This is call-loop."`')], "r1")).toEqual(["cli"]);
    expect(sayPathsUsed([toolUsed("r1", "ran `./packages/server/bin/vox say hi`")], "r1")).toEqual(["cli"]);
  });

  it("reports both when both answered, and only the request's own", () => {
    const events = [toolUsed("r1", "used vox say"), toolUsed("r1", "ran `vox say hi`"), toolUsed("r2", "used vox say")];
    expect(sayPathsUsed(events, "r1")).toEqual(["cli", "mcp"]);
    expect(sayPathsUsed([toolUsed("r2", "used vox say")], "r1")).toEqual([]);
  });

  it("does not take another vox subcommand for say", () => {
    expect(sayPathsUsed([toolUsed("r1", "ran `vox doctor`")], "r1")).toEqual([]);
  });
});
