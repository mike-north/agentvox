/**
 * Tests for caption grouping.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations#transcript-deltas
 */
import { describe, expect, it } from "vitest";
import { CAPTION_GAP_MS, CAPTION_MAX_CHARS, CaptionTracker } from "../../src/web/captions.js";

describe("CaptionTracker", () => {
  it("appends contiguous fragments verbatim, preserving their spacing", () => {
    const t = new CaptionTracker();
    t.addDelta("user", "What is", 1000, 1200);

    expect(t.addDelta("user", " the plan", 1200, 1500)).toBe("What is the plan");
  });

  it("starts a new line when the gap exceeds the threshold", () => {
    const t = new CaptionTracker();
    t.addDelta("user", "First thing.", 1000, 2000);

    const next = t.addDelta("user", " Second thing.", 2000 + CAPTION_GAP_MS + 1, 5000);

    expect(next).toBe("Second thing.");
  });

  it("keeps the line when the gap equals the threshold", () => {
    const t = new CaptionTracker();
    t.addDelta("user", "One", 0, 1000);

    expect(t.addDelta("user", " two", 1000 + CAPTION_GAP_MS, 3000)).toBe("One two");
  });

  it("tracks the two speakers independently (full duplex)", () => {
    const t = new CaptionTracker();
    t.addDelta("user", "I'd like", 1000, 1200);
    t.addDelta("assistant", "Sure", 1100, 1300);
    t.addDelta("user", " to change my booking", 1200, 1800);

    expect(t.text("user")).toBe("I'd like to change my booking");
    expect(t.text("assistant")).toBe("Sure");
  });

  it("truncates from the front at a word boundary beyond the maximum length", () => {
    const t = new CaptionTracker();
    const long = Array.from({ length: 200 }, (_, i) => `w${String(i)}`).join(" ");

    const text = t.addDelta("assistant", long, 0, 1000);

    expect(text.length).toBeLessThanOrEqual(CAPTION_MAX_CHARS + 1);
    expect(text.startsWith("…")).toBe(true);
    expect(text.endsWith("w199")).toBe(true);
  });

  it("replaces a line with server caption text, then starts fresh on the next delta", () => {
    const t = new CaptionTracker();
    t.addDelta("assistant", "old", 0, 100);

    expect(t.setText("assistant", "from server")).toBe("from server");
    expect(t.addDelta("assistant", "new", 150, 200)).toBe("new");
  });

  it("reset clears both lines", () => {
    const t = new CaptionTracker();
    t.addDelta("user", "a", 0, 1);
    t.addDelta("assistant", "b", 0, 1);

    t.reset();

    expect([t.text("user"), t.text("assistant")]).toEqual(["", ""]);
  });
});
