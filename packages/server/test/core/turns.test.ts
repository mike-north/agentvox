/**
 * Tests for transcript reassembly. Behaviour under test comes from the Live docs: transcripts are
 * delivered as fragments with start_ms/end_ms, "these events do not define complete turns or
 * include a transcript-done event", and `session.delegation.created` carries only `offset_ms`.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 * @see ../../../../docs/superpowers/specs/2026-10-30-voice-claude-design.md (core/turns.ts)
 */
import { describe, expect, it } from "vitest";
import type {
  InputTranscriptDeltaEvent,
  OutputTranscriptDeltaEvent,
} from "openai/resources/live/live";
import { TranscriptAssembler } from "../../src/core/turns.js";

let seq = 0;

function input(delta: string, start_ms: number, end_ms: number): InputTranscriptDeltaEvent {
  return {
    type: "session.input_transcript.delta",
    event_id: `evt_in_${String(seq++)}`,
    delta,
    start_ms,
    end_ms,
  };
}

function output(delta: string, start_ms: number, end_ms: number): OutputTranscriptDeltaEvent {
  return {
    type: "session.output_transcript.delta",
    event_id: `evt_out_${String(seq++)}`,
    delta,
    start_ms,
    end_ms,
  };
}

/** Feeds hand-written (text, start, end) user fragments in the given order. */
function feedUser(a: TranscriptAssembler, fragments: readonly [string, number, number][]): void {
  for (const [text, start, end] of fragments) a.feedInput(input(text, start, end));
}

describe("turn grouping", () => {
  it("keeps fragments separated by <= 900 ms in one turn and splits above it", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [
      ["Refactor the", 1000, 1800],
      [" parser", 2000, 2500], // gap 200
      [" please.", 3400, 3900], // gap exactly 900: same turn
      [" Also add tests.", 4801, 5600], // gap 901: new turn
    ]);
    expect(a.turns().map((t) => t.text)).toEqual([
      "Refactor the parser please.",
      "Also add tests.",
    ]);
  });

  it("reports turn boundaries from the first start and the latest end", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [
      ["Hello", 100, 400],
      [" there", 500, 900],
    ]);
    expect(a.turns()).toEqual([{ startMs: 100, endMs: 900, text: "Hello there" }]);
  });

  it("honours a custom turn gap", () => {
    const a = new TranscriptAssembler({ turnGapMs: 100 });
    feedUser(a, [
      ["one", 0, 500],
      [" two", 700, 900],
    ]);
    expect(a.turns().map((t) => t.text)).toEqual(["one", "two"]);
  });

  it("orders by start_ms rather than arrival order", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [
      [" world", 1500, 2000],
      ["Hello", 1000, 1400],
    ]);
    expect(a.turns().map((t) => t.text)).toEqual(["Hello world"]);
  });

  it("ignores whitespace-only fragments and returns no turns for no speech", () => {
    const a = new TranscriptAssembler();
    expect(a.turns()).toEqual([]);
    feedUser(a, [["   ", 0, 100]]);
    expect(a.turns()).toEqual([]);
  });
});

describe("requestTextSince", () => {
  function conversation(): TranscriptAssembler {
    const a = new TranscriptAssembler();
    feedUser(a, [
      ["What files are in this project?", 1000, 3000],
      ["Draw me the module diagram", 10_000, 12_000],
      [" and keep it small.", 12_200, 13_000],
    ]);
    return a;
  }

  it("with null returns all user speech from the start", () => {
    expect(conversation().requestTextSince(null)).toBe(
      "What files are in this project? Draw me the module diagram and keep it small.",
    );
  });

  it("returns only speech since the previous delegation offset", () => {
    expect(conversation().requestTextSince(5000)).toBe(
      "Draw me the module diagram and keep it small.",
    );
  });

  it("supports an upper bound for fragments that arrive after a later delegation", () => {
    expect(conversation().requestTextSince(null, 5000)).toBe("What files are in this project?");
  });

  it("falls back to the most recent turn when nothing new was said", () => {
    expect(conversation().requestTextSince(20_000)).toBe(
      "Draw me the module diagram and keep it small.",
    );
  });

  it("returns an empty string when the user has said nothing", () => {
    expect(new TranscriptAssembler().requestTextSince(null)).toBe("");
  });

  it("splits a turn that straddles the delegation offset by fragment start", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [
      ["Fix the bug", 1000, 2000],
      [" in the router", 2100, 3000],
    ]);
    expect(a.requestTextSince(2050)).toBe("in the router");
  });

  it("tracks the last delegation offset set by markDelegation", () => {
    const a = new TranscriptAssembler();
    expect(a.lastDelegationAtMs).toBeNull();
    a.markDelegation(4000);
    expect(a.lastDelegationAtMs).toBe(4000);
    a.markDelegation(9000);
    expect(a.lastDelegationAtMs).toBe(9000);
  });

  it("does not leak assistant speech into the request text", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [["Run the tests", 0, 1000]]);
    a.feedOutput(output("Sure, running them.", 1200, 2000));
    expect(a.requestTextSince(null)).toBe("Run the tests");
  });
});

describe("recentAssistantText", () => {
  it("returns the full text when it fits", () => {
    const a = new TranscriptAssembler();
    a.feedOutput(output("On it.", 0, 500));
    a.feedOutput(output(" Checking now.", 600, 1200));
    expect(a.recentAssistantText(100)).toBe("On it. Checking now.");
  });

  it("keeps the tail and never starts mid-word", () => {
    const a = new TranscriptAssembler();
    a.feedOutput(output("alpha beta gamma delta", 0, 1000));
    // The last 8 characters are "ma delta", which begins mid-word, so "ma" is dropped.
    expect(a.recentAssistantText(8)).toBe("delta");
    expect(a.recentAssistantText(11)).toBe("gamma delta");
  });

  it("orders assistant fragments by start_ms", () => {
    const a = new TranscriptAssembler();
    a.feedOutput(output(" two", 500, 900));
    a.feedOutput(output("one", 0, 400));
    expect(a.recentAssistantText(50)).toBe("one two");
  });

  it("returns an empty string with no assistant speech", () => {
    expect(new TranscriptAssembler().recentAssistantText(50)).toBe("");
  });
});

describe("bounded memory", () => {
  it("drops fragments older than the retention window", () => {
    const a = new TranscriptAssembler({ retentionMs: 60_000 });
    feedUser(a, [["ancient request", 0, 1000]]);
    a.feedOutput(output("ancient reply", 0, 1000));
    feedUser(a, [["fresh request", 100_000, 101_000]]);
    expect(a.turns().map((t) => t.text)).toEqual(["fresh request"]);
    expect(a.recentAssistantText(100)).toBe("");
  });

  it("keeps fragments inside the window", () => {
    const a = new TranscriptAssembler({ retentionMs: 60_000 });
    feedUser(a, [["recent", 50_000, 51_000]]);
    feedUser(a, [["newer", 100_000, 101_000]]);
    expect(a.turns().map((t) => t.text)).toEqual(["recent", "newer"]);
  });

  it("defaults to a 10 minute window", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [["old", 0, 1000]]);
    feedUser(a, [["edge", 599_000, 600_000]]);
    expect(a.turns().map((t) => t.text)).toEqual(["old", "edge"]);
    feedUser(a, [["later", 700_000, 701_000]]);
    expect(a.turns().map((t) => t.text)).toEqual(["edge", "later"]);
  });
});

describe("wall-clock anchoring across voice sessions", () => {
  // Regression: the bridge outlives GPT-Live sessions and every session's timeline starts at
  // 0 ms, so fragments of two conversations were merge-sorted word by word
  // ("I you're am sending talking to you tiny little normally HTTP requests").
  it("keeps two sessions apart by anchoring each to its own epoch", () => {
    const a = new TranscriptAssembler();
    a.beginSession(1_000_000);
    feedUser(a, [
      ["you're sending", 1000, 1500],
      [" tiny HTTP requests", 1600, 2400],
    ]);
    a.markDelegation(2500);
    a.beginSession(1_060_000);
    feedUser(a, [
      ["I am talking", 1050, 1550],
      [" to you normally", 1650, 2450],
    ]);
    expect(a.turns().map((t) => t.text)).toEqual(["you're sending tiny HTTP requests", "I am talking to you normally"]);
    expect(a.lastDelegationAtMs).toBe(1_002_500);
    expect(a.requestTextSince(a.lastDelegationAtMs, a.absoluteMs(2600))).toBe("I am talking to you normally");
  });

  it("carries speech after the last delegation of a dropped call into the next session", () => {
    const a = new TranscriptAssembler();
    a.beginSession(1_000_000);
    feedUser(a, [["first request", 1000, 1500]]);
    a.markDelegation(1600);
    feedUser(a, [["and one more thing", 3000, 3800]]); // never delegated: the call dropped
    a.beginSession(1_030_000);
    feedUser(a, [["as I was saying", 500, 1200]]);
    expect(a.requestTextSince(a.lastDelegationAtMs, a.absoluteMs(1300))).toBe(
      "and one more thing as I was saying",
    );
  });

  it("prunes by absolute time, so a long gap between sessions drops the old session", () => {
    const a = new TranscriptAssembler({ retentionMs: 60_000 });
    a.beginSession(1_000_000);
    feedUser(a, [["old call", 1000, 1500]]);
    a.beginSession(1_100_000);
    feedUser(a, [["new call", 1000, 1500]]);
    expect(a.turns().map((t) => t.text)).toEqual(["new call"]);
  });

  it("clear() forgets fragments and the delegation marker (End conversation)", () => {
    const a = new TranscriptAssembler();
    a.beginSession(1_000_000);
    feedUser(a, [["you're sending tiny HTTP requests", 1000, 2400]]);
    a.markDelegation(2500);
    a.feedOutput(output("Yes, over the socket.", 2600, 3500));
    a.clear();
    expect(a.turns()).toEqual([]);
    expect(a.lastDelegationAtMs).toBeNull();
    expect(a.recentAssistantText(100)).toBe("");
    feedUser(a, [["fresh start", 4000, 4500]]);
    expect(a.requestTextSince(a.lastDelegationAtMs)).toBe("fresh start");
  });
});
