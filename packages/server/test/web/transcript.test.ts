/**
 * Tests for the companion page's transcript log. Grouping rules follow the Live transcript
 * delta semantics: fragments carry start_ms/end_ms and no turn boundaries.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations#transcript-deltas
 */
import { describe, expect, it } from "vitest";
import { MAX_TURNS, TURN_GAP_MS, TranscriptLog } from "../../src/web/transcript.js";

describe("TranscriptLog", () => {
  it("appends contiguous fragments to one turn and starts a new turn after a gap", () => {
    const log = new TranscriptLog();
    expect(log.addDelta("user", "Fix the", 1000, 1400)?.created).toBe(true);
    expect(log.addDelta("user", " parser", 1500, 1900)?.created).toBe(false);
    expect(log.addDelta("user", " please", 1900 + TURN_GAP_MS, 4000)?.created).toBe(false);
    expect(log.addDelta("user", "Now tests", 4000 + TURN_GAP_MS + 1, 7000)?.created).toBe(true);
    expect(log.turns().map((t) => t.text)).toEqual(["Fix the parser please", "Now tests"]);
  });

  it("interleaves the two speakers without gluing their text together", () => {
    const log = new TranscriptLog();
    log.addDelta("user", "Can you", 1000, 1300);
    log.addDelta("assistant", "mm-hm", 1200, 1400);
    log.addDelta("user", " check it", 1400, 1800);
    expect(log.turns().map((t) => [t.role, t.text])).toEqual([
      ["user", "Can you check it"],
      ["assistant", "mm-hm"],
    ]);
  });

  it("never continues a turn across sessions, whose timelines restart at 0", () => {
    const log = new TranscriptLog();
    log.addDelta("assistant", "Did you want tests too?", 50_000, 52_000);
    log.endSession();
    const next = log.addDelta("assistant", "Hi again", 100, 600);
    expect(next?.created).toBe(true);
    expect(log.turns()).toHaveLength(2);
  });

  it("keeps late deltas and captions from restoring a forgotten conversation during teardown", () => {
    const log = new TranscriptLog();
    log.addDelta("assistant", "Did you want", 1000, 1500);

    log.forgetCurrentSession();
    expect(log.turns()).toEqual([]);
    expect(log.addDelta("assistant", " tests too?", 1550, 2100)).toBeNull();
    expect(log.addText("assistant", " tests too?")).toBeNull();
    expect(log.turns()).toEqual([]);

    log.endSession();
    expect(log.turns()).toEqual([]);
    expect(log.addDelta("assistant", "Hi again", 100, 600)?.created).toBe(true);
    expect(log.turns().map((turn) => turn.text)).toEqual(["Hi again"]);
  });

  it("applies untimed server text to the latest turn only when that speaker spoke last", () => {
    const log = new TranscriptLog();
    log.addText("assistant", "What files");
    log.addText("assistant", " are there?");
    log.addText("user", "All of them");
    log.addText("assistant", "Okay");
    expect(log.turns().map((t) => [t.role, t.text])).toEqual([
      ["assistant", "What files are there?"],
      ["user", "All of them"],
      ["assistant", "Okay"],
    ]);
    expect(log.turns()[0]?.startMs).toBeNull();
  });

  it("drops the oldest turns beyond the cap", () => {
    const log = new TranscriptLog();
    for (let i = 0; i < MAX_TURNS + 5; i++) log.addText(i % 2 === 0 ? "user" : "assistant", `t${String(i)}`);
    const turns = log.turns();
    expect(turns).toHaveLength(MAX_TURNS);
    expect(turns[0]?.text).toBe("t5");
  });

  it("trims leading whitespace at the start of a turn", () => {
    const log = new TranscriptLog();
    expect(log.addDelta("user", "  hello", 0, 500)?.turn.text).toBe("hello");
  });
});
