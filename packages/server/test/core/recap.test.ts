/**
 * Tests for the resume briefing sent to a new voice session. The budget comes from the Live
 * API's 500-token cap on instruction appends.
 *
 * @see https://developers.openai.com/api/docs/guides/live-prompting
 * @see ../../../../docs/superpowers/specs/2026-10-30-voice-claude-design.md (session continuity addendum)
 */
import { describe, expect, it } from "vitest";
import { RECAP_MAX_CHARS, buildRecap } from "../../src/core/recap.js";
import type { UserTurn } from "../../src/core/turns.js";

const BOARD = {
  title: "Session continuity",
  summary: "A plan to brief every new voice session.",
  markdown: null,
  mermaid: null,
  updatedAt: "2026-11-01T00:00:00.000Z",
};

function turn(text: string, startMs: number): UserTurn {
  return { startMs, endMs: startMs + 1000, text };
}

describe("buildRecap", () => {
  it("returns null when there is nothing to resume", () => {
    expect(buildRecap({ turns: [], assistantTail: "", whiteboard: null, activeDelegationId: null })).toBeNull();
  });

  it("includes the whiteboard, open work, the assistant tail and recent user turns", () => {
    const text = buildRecap({
      turns: [turn("fix the parser", 1000), turn("and add tests", 5000)],
      assistantTail: "On it, running the tests now.",
      whiteboard: BOARD,
      activeDelegationId: "item_1",
    });
    expect(text).toContain("resuming a conversation");
    expect(text).toContain('"Session continuity" — A plan to brief every new voice session.');
    expect(text).toContain("still in progress in the terminal");
    expect(text).toContain('The last thing you said: "On it, running the tests now."');
    expect(text).toMatch(/- "fix the parser"\n- "and add tests"$/);
  });

  it("frames the recap as silent background behind a plain greeting", () => {
    const text = buildRecap({ turns: [turn("hello", 0)], assistantTail: "", whiteboard: null, activeDelegationId: null });
    expect(text).toMatch(/Do not announce or summarize/);
    expect(text).toMatch(/brief casual greeting/);
  });

  it("keeps the newest turns when the budget is tight and stays under the cap", () => {
    const turns = Array.from({ length: 20 }, (_, i) => turn(`request number ${String(i)} ${"x".repeat(200)}`, i * 10_000));
    const text = buildRecap({ turns, assistantTail: "y".repeat(2000), whiteboard: BOARD, activeDelegationId: null });
    expect(text).not.toBeNull();
    expect(text?.length ?? 0).toBeLessThanOrEqual(RECAP_MAX_CHARS);
    expect(text).toContain("request number 19");
    expect(text).not.toContain("request number 0 ");
  });

  it("skips empty turns and collapses whitespace", () => {
    const text = buildRecap({ turns: [turn("  ", 0), turn("a   b\n c", 1000)], assistantTail: "", whiteboard: null, activeDelegationId: null });
    expect(text).toMatch(/- "a b c"$/);
  });
});
