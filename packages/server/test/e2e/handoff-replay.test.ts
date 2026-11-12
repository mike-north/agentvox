/** Replay composition preserves source words and blinds the presentation labels to the judge. */
import { describe, expect, it } from "vitest";
import { composeFeed, composeBriefed, removeReplyToken, replayModel, shuffleWithSeed } from "../../e2e/replay/handoff-replay.js";

describe("handoff replay composition", () => {
  it("requires a caller-selected replay configuration", () => {
    expect(replayModel({ VOX_REPLAY_MODEL: "fixture" })).toBe("fixture");
    expect(() => replayModel({})).toThrow();
  });
  const source = '[agentvox · request example] Spoken request from the user:\nVoice agent: "A synthetic question?"\nThe user: "A synthetic answer."\nReply for voice with the say tool.\nReply token for this call: vrt_example. Do not speak it.';
  it("presents the ordered quoted turns before the act instruction", () => {
    const feed = composeFeed(source);
    expect(feed).toContain('Voice agent: "A synthetic question?"\nThe user: "A synthetic answer."');
    expect(feed.indexOf("A synthetic answer.")).toBeLessThan(feed.indexOf("Act now"));
    expect(feed).not.toContain("vrt_example");
  });
  it("preserves exact quoted words underneath the brief", () => {
    expect(composeBriefed("A short synthetic brief.", source)).toContain('The user: "A synthetic answer."');
    expect(composeBriefed("A short synthetic brief.", source)).not.toContain("vrt_example");
  });
  it("removes only a call reply-token instruction when preparing non-baseline presentations", () => {
    expect(removeReplyToken(source)).not.toContain("vrt_example");
    expect(removeReplyToken(source)).toContain("A synthetic answer.");
  });
  it("reproducibly shuffles distinct anonymized candidates", () => {
    const rows = ["one", "two", "three", "four"];
    expect(shuffleWithSeed(rows, 17)).toEqual(shuffleWithSeed(rows, 17));
    expect([...shuffleWithSeed(rows, 17)].sort()).toEqual([...rows].sort());
  });
});
