/**
 * Tests for transcript reassembly. Behaviour under test comes from the Live docs: transcripts are
 * delivered as fragments with start_ms/end_ms, "these events do not define complete turns or
 * include a transcript-done event", and `session.delegation.created` carries only `offset_ms`.
 * Fragments "arrive for intervals that contain text, and delivery can be uneven", so a fragment
 * can land after a delegation that was cut before it.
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
import { TranscriptAssembler, type ExchangeTurn } from "../../src/core/turns.js";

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

/** The user's words in an exchange, joined as one request: what the user asked. */
function userWords(turns: readonly ExchangeTurn[]): string {
  return turns
    .filter((t) => t.speaker === "user")
    .map((t) => t.text)
    .join(" ");
}

/** An exchange as (speaker, text) pairs, for assertions that ignore timing. */
function lines(turns: readonly ExchangeTurn[]): [string, string][] {
  return turns.map((t) => [t.speaker, t.text]);
}

/** Feeds hand-written (text, start, end) user fragments in the given order. */
function feedUser(a: TranscriptAssembler, fragments: readonly [string, number, number][]): void {
  for (const [text, start, end] of fragments) a.feedInput(input(text, start, end));
}

describe("settled conversation delivery", () => {
  it("preserves spacing across fragments of the same turn", () => {
    const a = new TranscriptAssembler();
    a.feedInput(input("Re", 100, 150));
    a.feedInput(input("lease branch", 150, 300));
    expect(lines(a.takeSettled().turns)).toEqual([["user", "Release branch"]]);
  });

  it("takes each fragment once, in conversation order, without claiming it from a request", () => {
    const a = new TranscriptAssembler();
    a.feedInput(input("Hello", 100, 300));
    a.feedOutput(output("Which branch?", 1400, 1600));
    a.feedInput(input("Release.", 2600, 2800));
    const batch = a.takeSettled();
    expect(lines(batch.turns)).toEqual([["user", "Hello"], ["voice", "Which branch?"], ["user", "Release."]]);
    expect(new Set(batch.fragmentIds).size).toBe(3);
    expect(batch.turnFragments.map((ids) => ids.length)).toEqual([1, 1, 1]);
    expect(batch.turnFragments.flat()).toEqual(batch.fragmentIds);
    expect(a.takeSettled().fragmentIds).toEqual([]);
    const request = a.takeRequest(a.markAt(3000), "d1");
    expect(request.fragmentIds).toEqual(batch.fragmentIds);
    expect(userWords(request.turns)).toBe("Hello Release.");
  });

  it("keeps a late fragment identifiable and rejects a fragment from before a new binding", () => {
    const a = new TranscriptAssembler();
    a.beginBinding(100);
    a.feedInput(input("First", 100, 200));
    const first = a.takeSettled();
    a.feedInput(input(" late", 150, 190));
    const late = a.takeSettled();
    expect(late.fragmentIds).toHaveLength(1);
    expect(first.fragmentIds).not.toContain(late.fragmentIds[0]);
    a.beginBinding(300);
    expect(a.feedInput(input("old", 250, 320))).toBe("before-binding");
    expect(a.takeSettled().fragmentIds).toEqual([]);
    a.feedInput(input("new", 300, 400));
    expect(lines(a.takeSettled().turns)).toEqual([["user", "new"]]);
  });
});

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

/** The user's words a delegation at `offsetMs` takes, as request `id` (named after the offset by default). */
function take(a: TranscriptAssembler, offsetMs: number, id = `d_${String(offsetMs)}`): string {
  return userWords(a.takeRequest(a.markAt(offsetMs), id).turns);
}

describe("takeRequest: the user's words", () => {
  function conversation(): TranscriptAssembler {
    const a = new TranscriptAssembler();
    feedUser(a, [
      ["What files are in this project?", 1000, 3000],
      ["Draw me the module diagram", 10_000, 12_000],
      [" and keep it small.", 12_200, 13_000],
    ]);
    return a;
  }

  it("takes all user speech before the first cut", () => {
    expect(take(conversation(), 20_000)).toBe(
      "What files are in this project? Draw me the module diagram and keep it small.",
    );
  });

  it("takes only speech no earlier request claimed", () => {
    const a = conversation();
    expect(take(a, 5000)).toBe("What files are in this project?");
    expect(take(a, 14_000)).toBe("Draw me the module diagram and keep it small.");
  });

  it("leaves a separate turn that starts after the cut to the next request", () => {
    const a = conversation();
    expect(take(a, 5000)).toBe("What files are in this project?");
    expect(a.takeRequest(a.markAt(5000), "d_test").turns.map((t) => t.text)).not.toContain("What files are in this project?");
  });

  it("repeats the most recent turn when nothing new was said, close to that turn", () => {
    const a = conversation();
    take(a, 13_100);
    expect(take(a, 13_900)).toBe("Draw me the module diagram and keep it small.");
  });

  // A new request whose transcript had not arrived yet was taken for a repeat of the last turn,
  // seconds after it.
  it("repeats nothing for a word-less cut further from the latest turn than the turn gap (bug: a late transcript's request taken for a repeat)", () => {
    const a = conversation();
    take(a, 13_100, "d_a");
    const cut = a.takeRequest(a.markAt(13_901), "d_b");
    expect(cut.turns).toEqual([]);
    expect(cut.repeats).toEqual([]);
  });

  // A request whose words began exactly at its delegation's offset claimed none of them, yet was
  // handed those words as "the latest turn"; still unclaimed, they were handed over again at the
  // start of the next request.
  it("claims the words it is handed when its cut falls at their start (bug: a request's words handed over again with the next one)", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [["Wait ten seconds, then tell me the branch.", 12_750, 12_750]]);
    expect(userWords(a.takeRequest(a.markAt(12_750), "d_a").turns)).toBe("Wait ten seconds, then tell me the branch.");
    feedUser(a, [["Actually, tell me the latest commit instead.", 14_262, 14_262]]);
    const next = a.takeRequest(a.markAt(14_263), "d_b");
    expect(userWords(next.turns)).toBe("Actually, tell me the latest commit instead.");
    expect(next.repeats).toEqual([]);
  });

  it("hands a word-less cut only the latest turn's words no request has claimed", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [["Fix the parser", 1_000, 1_600]]);
    take(a, 1_700, "d_a");
    // The turn's rest arrives after d_a's cut, and d_b's cut falls before it begins.
    feedUser(a, [[" and the docs.", 1_800, 2_400]]);
    const cut = a.takeRequest(a.markAt(1_750), "d_b");
    expect(userWords(cut.turns)).toBe("and the docs.");
    expect(cut.repeats).toEqual([]);
    expect(a.takeRequest(a.markAt(2_500), "d_c").repeats).toEqual(["d_a", "d_b"]);
  });

  it("says whether a cut would claim any of the user's words", () => {
    const a = conversation();
    expect(a.claimsAt(a.markAt(500))).toBe(false);
    expect(a.claimsAt(a.markAt(1001))).toBe(true);
    take(a, 5000);
    expect(a.claimsAt(a.markAt(9000))).toBe(false);
    expect(a.claimsAt(a.markAt(10_001))).toBe(true);
    feedUser(a, [["   ", 14_000, 14_200]]);
    take(a, 13_500);
    expect(a.claimsAt(a.markAt(15_000))).toBe(false);
  });

  it("returns an empty string when the user has said nothing", () => {
    expect(take(new TranscriptAssembler(), 1000)).toBe("");
  });

  // Bug: the last word of an utterance landed at the start of the next request.
  // GPT-Live delegated inside the final word, so that word's fragment starts after the cut.
  it("keeps the rest of the turn the cut falls inside (bug: the last word slipped into the next request)", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [
      ["Is that a one-time thing, or per call", 1000, 2700],
      [" basis?", 2850, 3200],
      ["Also check the logs.", 6000, 7000],
    ]);
    expect(take(a, 2800)).toBe("Is that a one-time thing, or per call basis?");
    expect(take(a, 7100)).toBe("Also check the logs.");
  });

  // Bug (silent variant): a fragment that started before the cut but arrived after it
  // was in neither request.
  it("never drops a fragment that arrives after its request was cut (bug: late words vanished)", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [["And keep it", 1000, 1500]]);
    expect(take(a, 2000)).toBe("And keep it");
    expect(a.feedInput(input(" short.", 1600, 1900))).toBe("late");
    feedUser(a, [["Thanks.", 5000, 5500]]);
    expect(take(a, 5600)).toBe("short. Thanks.");
  });

  // Every fragment continuing the cut turn was reported late, so a user who simply
  // talked on after a cut showed as a dozen missed words.
  it("reports late only a fragment that starts inside what the request was cut from (bug: talking on counted as late)", () => {
    const a = new TranscriptAssembler();
    expect(a.feedInput(input("Run the", 1000, 1500))).toBe("current");
    take(a, 1600);
    // The request's own last word, transcribed only after the cut.
    expect(a.feedInput(input(" tests", 1520, 1590))).toBe("late");
    // The user talking on, in the same breath and later.
    expect(a.feedInput(input(" please", 1700, 2000))).toBe("current");
    expect(a.feedInput(input(" and the docs", 2100, 2400))).toBe("current");
    expect(a.feedInput(input("Something else.", 6000, 7000))).toBe("current");
  });

  it("says whether a cut falls inside an open user turn", () => {
    const a = new TranscriptAssembler();
    expect(a.userTurnOpenAt(a.markAt(1000))).toBe(false);
    feedUser(a, [["Fix the bug", 1000, 2000]]);
    expect(a.userTurnOpenAt(a.markAt(1900))).toBe(true);
    expect(a.userTurnOpenAt(a.markAt(2900))).toBe(true);
    expect(a.userTurnOpenAt(a.markAt(2901))).toBe(false);
    expect(a.takeRequest(a.markAt(2500), "d_test").userTurnOpen).toBe(true);
  });

  // "fix the parser and the docs", delegated twice in one breath. The first cut claims
  // the whole turn; the second, with nothing left, repeated it and so handed Claude it twice.
  it("names the requests that claimed the turn a word-less cut repeats (bug: a second delegation in one turn repeated it)", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [["fix the", 1000, 1400], [" parser", 1450, 1800], [" and the docs", 1850, 2600]]);
    expect(take(a, 1420, "d_a")).toBe("fix the parser and the docs");
    const second = a.takeRequest(a.markAt(2200), "d_b");
    expect(userWords(second.turns)).toBe("fix the parser and the docs");
    expect(second.repeats).toEqual(["d_a"]);
  });

  it("claims only the new words for a second delegation that has some, and names no repeat", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [["fix the parser", 1000, 1800]]);
    expect(take(a, 1700, "d_a")).toBe("fix the parser");
    feedUser(a, [["and then the docs", 4000, 4800]]);
    const second = a.takeRequest(a.markAt(4900), "d_b");
    expect(userWords(second.turns)).toBe("and then the docs");
    expect(second.repeats).toEqual([]);
  });

  it("leaves an unrelated future turn for its own delegation (bug: a word-less cut claimed future words)", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [["later words", 5000, 5600]]);
    const early = a.takeRequest(a.markAt(1000), "d_a");
    expect(early.turns).toEqual([]);
    expect(early.fragmentIds).toEqual([]);
    const later = a.takeRequest(a.markAt(5600), "d_b");
    expect(lines(later.turns)).toEqual([["user", "later words"]]);
    expect(later.fragmentIds).toHaveLength(1);
    expect(later.repeats).toEqual([]);
  });

  it("recognizes a repeated delegation even when a distant future turn has already arrived", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [["fix the parser", 1000, 1800]]);
    expect(take(a, 1700, "d_a")).toBe("fix the parser");
    feedUser(a, [["later words", 3500, 3650]]);

    const repeat = a.takeRequest(a.markAt(2200), "d_b");
    expect(userWords(repeat.turns)).toBe("fix the parser");
    expect(repeat.repeats).toEqual(["d_a"]);
    expect(take(a, 3700, "d_c")).toBe("later words");
  });

  it("never claims a fragment twice", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [["one", 1000, 1500], [" two", 1600, 2000]]);
    expect(take(a, 1550)).toBe("one two");
    feedUser(a, [["three", 5000, 5500]]);
    expect(take(a, 5600)).toBe("three");
  });

  it("never attributes assistant speech to the user", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [["Run the tests", 0, 1000]]);
    a.feedOutput(output("Sure, running them.", 1200, 2000));
    expect(take(a, 3000)).toBe("Run the tests");
  });
});

describe("takeRequest: both speakers", () => {
  it("interleaves the voice model's turns with the user's by start time, labelled by speaker", () => {
    const a = new TranscriptAssembler();
    a.feedOutput(output("Which branch", 1000, 1500));
    a.feedOutput(output(" do you mean?", 1500, 2000));
    feedUser(a, [["The release branch.", 2500, 3500]]);
    a.feedOutput(output("And which tests?", 4000, 4800));
    feedUser(a, [["Only the slow ones.", 5200, 6000]]);
    expect(lines(a.takeRequest(a.markAt(9000), "d_test").turns)).toEqual([
      ["voice", "Which branch do you mean?"],
      ["user", "The release branch."],
      ["voice", "And which tests?"],
      ["user", "Only the slow ones."],
    ]);
  });

  it("keeps only the voice turns between the previous cut and this one", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [["Old request.", 0, 500]]);
    a.feedOutput(output("Old answer.", 600, 900));
    take(a, 1000);
    a.feedOutput(output("New question?", 2000, 2500));
    feedUser(a, [["New answer.", 3000, 3500]]);
    a.feedOutput(output("After the delegation.", 5000, 5500));
    expect(lines(a.takeRequest(a.markAt(4600), "d_test").turns)).toEqual([
      ["voice", "New question?"],
      ["user", "New answer."],
    ]);
  });

  it("re-delegating with no new words repeats the last user turn alone, without the voice", () => {
    const a = new TranscriptAssembler();
    feedUser(a, [["Run the tests.", 0, 1000]]);
    take(a, 1100);
    a.feedOutput(output("Should I?", 1200, 1800));
    expect(lines(a.takeRequest(a.markAt(1900), "d_test").turns)).toEqual([["user", "Run the tests."]]);
  });

  it("is empty when the user has said nothing, whatever the voice said", () => {
    const a = new TranscriptAssembler();
    a.feedOutput(output("Hi there, what can I do?", 0, 1000));
    expect(a.takeRequest(a.markAt(2000), "d_test").turns).toEqual([]);
  });

  it("orders by absolute time across a resumed call, though the new session's offsets restart", () => {
    const a = new TranscriptAssembler();
    a.beginSession(1_000_000);
    feedUser(a, [["first request", 1000, 1500]]);
    take(a, 1600);
    a.feedOutput(output("Which environment should it run in?", 5000, 6500)); // then the call drops
    a.beginSession(1_100_000);
    feedUser(a, [["staging, please", 1000, 1800]]);
    expect(lines(a.takeRequest(a.markAt(2000), "d_test").turns)).toEqual([
      ["voice", "Which environment should it run in?"],
      ["user", "staging, please"],
    ]);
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
    expect(take(a, 2500)).toBe("you're sending tiny HTTP requests");
    a.beginSession(1_060_000);
    feedUser(a, [
      ["I am talking", 1050, 1550],
      [" to you normally", 1650, 2450],
    ]);
    expect(a.turns().map((t) => t.text)).toEqual(["you're sending tiny HTTP requests", "I am talking to you normally"]);
    expect(take(a, 2600)).toBe("I am talking to you normally");
  });

  it("carries speech after the last delegation of a dropped call into the next session", () => {
    const a = new TranscriptAssembler();
    a.beginSession(1_000_000);
    feedUser(a, [["first request", 1000, 1500]]);
    take(a, 1600);
    feedUser(a, [["and one more thing", 3000, 3800]]); // never delegated: the call dropped
    a.beginSession(1_030_000);
    feedUser(a, [["as I was saying", 500, 1200]]);
    expect(take(a, 1300)).toBe("and one more thing as I was saying");
  });

  it("prunes by absolute time, so a long gap between sessions drops the old session", () => {
    const a = new TranscriptAssembler({ retentionMs: 60_000 });
    a.beginSession(1_000_000);
    feedUser(a, [["old call", 1000, 1500]]);
    a.beginSession(1_100_000);
    feedUser(a, [["new call", 1000, 1500]]);
    expect(a.turns().map((t) => t.text)).toEqual(["new call"]);
  });

  it("clear() forgets fragments and every cut (End conversation)", () => {
    const a = new TranscriptAssembler();
    a.beginSession(1_000_000);
    feedUser(a, [["you're sending tiny HTTP requests", 1000, 2400]]);
    take(a, 2500);
    a.feedOutput(output("Yes, over the socket.", 2600, 3500));
    a.clear();
    expect(a.turns()).toEqual([]);
    expect(a.recentAssistantText(100)).toBe("");
    // With every cut forgotten, nothing is late and the old voice line is gone.
    expect(a.feedInput(input("fresh start", 1000, 1500))).toBe("current");
    expect(lines(a.takeRequest(a.markAt(1600), "d_test").turns)).toEqual([["user", "fresh start"]]);
  });
});

// Regression: after a re-bind, a request carried the voice model's lines and the user's
// "Okay" from while the bridge served the previous session.
describe("beginBinding: a re-bind is a boundary", () => {
  it("forgets everything said before the bind, by either speaker", () => {
    const a = new TranscriptAssembler();
    a.beginSession(1_000_000);
    a.feedOutput(output("The recent decisions with reasons.", 3_000, 6_000));
    a.feedInput(input("Okay", 6_500, 6_800));
    a.beginBinding(1_010_000);
    expect(a.turns()).toEqual([]);
    a.feedInput(input("list the open pull requests", 12_000, 13_000));
    expect(lines(a.takeRequest(a.markAt(13_100), "d_test").turns)).toEqual([["user", "list the open pull requests"]]);
  });

  it("drops a fragment that started before the bind, however late it arrives, and reports it", () => {
    const a = new TranscriptAssembler();
    a.beginSession(1_000_000);
    a.beginBinding(1_010_000);
    expect(a.feedInput(input("and the grants too", 7_000, 7_600))).toBe("before-binding");
    a.feedOutput(output("Sure.", 8_000, 8_500));
    expect(a.feedInput(input("list the open pull requests", 12_000, 13_000))).toBe("current");
    expect(lines(a.takeRequest(a.markAt(13_100), "d_test").turns)).toEqual([["user", "list the open pull requests"]]);
  });

  it("keeps the boundary when the conversation is ended", () => {
    const a = new TranscriptAssembler();
    a.beginSession(1_000_000);
    a.beginBinding(1_010_000);
    a.clear();
    expect(a.feedInput(input("and the grants too", 7_000, 7_600))).toBe("before-binding");
    expect(a.feedInput(input("hello", 11_000, 11_400))).toBe("current");
  });
});
