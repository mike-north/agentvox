/**
 * Tests for choosing which of the voice model's words travel with a spoken request. Expected lines
 * are written by hand from the module's stated rules: the user's words are kept whole; voice
 * filler, re-spoken `say` text that adds nothing to the `say`, and the lead-in after the user's
 * last words are dropped; each voice run keeps its last {@link VOICE_RUN_MAX_CHARS} characters at
 * a sentence boundary, and all voice text together at most {@link VOICE_MAX_CHARS}, newest first.
 *
 * @see ../../src/core/exchange.ts
 */
import { describe, expect, it } from "vitest";
import {
  composeExchange,
  isFiller,
  isSayEcho,
  VOICE_MAX_CHARS,
  VOICE_RUN_MAX_CHARS,
} from "../../src/core/exchange.js";
import type { ExchangeTurn } from "../../src/core/turns.js";

let clock = 0;

/** A user turn; turns are timed in the order they are written. */
function user(text: string): ExchangeTurn {
  clock += 1000;
  return { speaker: "user", startMs: clock, endMs: clock + 500, text };
}

/** A voice-model turn; turns are timed in the order they are written. */
function voice(text: string): ExchangeTurn {
  clock += 1000;
  return { speaker: "voice", startMs: clock, endMs: clock + 500, text };
}

describe("isFiller", () => {
  it("treats backchannel and greetings as filler", () => {
    for (const s of ["Mm-hmm.", "Right.", "Yeah.", "Okay, got it.", "Uh-huh!", "Sounds good.", "Hey, welcome back!", "I see."]) {
      expect(isFiller(s), s).toBe(true);
    }
  });

  it("keeps a sentence with any word outside the filler set", () => {
    for (const s of ["Right, which branch?", "Okay, the tests.", "Yeah, but slower.", "Got the logs."]) {
      expect(isFiller(s), s).toBe(false);
    }
  });
});

describe("isSayEcho", () => {
  const SAYS = ["I renamed the helper and the parser tests pass now."];

  it("catches the voice model rewording a say", () => {
    expect(isSayEcho("Claude says the helper is renamed and the parser tests are passing.", SAYS)).toBe(true);
  });

  it("keeps a near miss that shares a topic word but says something new", () => {
    expect(isSayEcho("The parser also has a slow benchmark we could look at.", SAYS)).toBe(false);
  });

  it("never drops a question, even one that repeats a say", () => {
    expect(isSayEcho("Want me to delete the old migration?", ["Want me to delete the old migration?"])).toBe(false);
  });

  it("does not judge a sentence with fewer than three content words", () => {
    expect(isSayEcho("Tests pass.", SAYS)).toBe(false);
  });

  it("compares against each say on its own, not their union", () => {
    // Together the two says hold 5 of the sentence's 7 content words; each alone at most 3.
    const says = ["The helper is renamed.", "The parser tests pass now."];
    expect(isSayEcho("Renamed the helper, fixed the lint, and parser tests pass.", says)).toBe(false);
  });

  it("finds nothing to echo when no say was spoken", () => {
    expect(isSayEcho("Claude says the helper is renamed and the parser tests are passing.", [])).toBe(false);
  });

  // An echo is safe to drop only because the agent already knows what it said. A sentence that
  // shares most of a say's words but adds or changes something is not that: dropping it leaves the
  // user's "yes" answering a line the agent never saw.
  describe("bug: a restated say that carries new meaning was dropped as an echo", () => {
    it("keeps a negated proposal", () => {
      expect(isSayEcho("Let's not delete the old migration files yet.", ["I'll delete the old migration files."])).toBe(false);
      expect(isSayEcho("Claude won't delete the old migration files.", ["I'll delete the old migration files."])).toBe(false);
    });

    it("keeps a restatement that drops the say's negation", () => {
      expect(isSayEcho("Claude changed the public API.", ["I didn't change the public API."])).toBe(false);
    });

    it("keeps a new number", () => {
      expect(isSayEcho("Let's raise the timeout to 60 seconds.", ["I can raise the timeout to 30 seconds."])).toBe(false);
    });

    it("keeps a swapped name", () => {
      const says = ["I'll put the retry logic in the client module."];
      expect(isSayEcho("Let's put the retry logic in the server module.", says)).toBe(false);
    });

    it("keeps an added qualifier", () => {
      const says = ["I can push the branch and open the pull request."];
      expect(isSayEcho("Claude will push the branch and open a draft pull request.", says)).toBe(false);
    });

    it("keeps a rewording that adds even one word, since a harmless word cannot be told from a meaningful one", () => {
      expect(isSayEcho("Claude finished renaming the helper and the parser tests pass.", SAYS)).toBe(false);
    });
  });

  describe("still drops a true echo", () => {
    it("drops a change of tense or reporting words", () => {
      const says = ["I renamed the helper and fixed the parser tests."];
      expect(isSayEcho("Claude is renaming the helper and fixing the parser tests.", says)).toBe(true);
    });

    it("drops a restatement with the same number", () => {
      expect(isSayEcho("The build passes with all 42 tests.", ["The build passes, all 42 tests."])).toBe(true);
    });

    it("drops a restatement that keeps the say's negation", () => {
      expect(isSayEcho("Claude says it didn't change the public API.", ["I didn't change the public API."])).toBe(true);
    });

    it("drops a restatement that leaves out some of the say", () => {
      expect(isSayEcho("The parser tests pass now.", SAYS)).toBe(true);
    });
  });
});

describe("composeExchange", () => {
  it("is empty when there are no user words", () => {
    expect(composeExchange([], [])).toEqual([]);
    expect(composeExchange([voice("Anything else?")], [])).toEqual([]);
  });

  it("is the user's words alone when the voice said only filler, merging the turns it split", () => {
    expect(composeExchange([user("Run the tests,"), voice("Mm-hmm."), user("then the lint.")], [])).toEqual([
      { speaker: "user", text: "Run the tests, then the lint." },
    ]);
  });

  it("drops the voice model's lead-in after the user's last words", () => {
    expect(composeExchange([voice("Which file?"), user("The router."), voice("On it, handing that over.")], [])).toEqual([
      { speaker: "voice", text: "Which file?" },
      { speaker: "user", text: "The router." },
    ]);
  });

  it("drops filler and re-spoken say sentences inside a voice turn, keeping the rest", () => {
    const says = ["I renamed the helper and the parser tests pass now."];
    expect(
      composeExchange(
        [voice("Okay. Claude says the helper is renamed and the parser tests are passing. Should it push?"), user("Yes.")],
        says,
      ),
    ).toEqual([
      { speaker: "voice", text: "Should it push?" },
      { speaker: "user", text: "Yes." },
    ]);
  });

  it("keeps the last whole sentences of a long voice run, nearest the user's answer", () => {
    // 3 × 79 characters: the last two fit in 200 with their joining space, the first does not.
    const sentence = (n: string): string => `Sentence ${n} is padded out with plenty of words to reach seventy-nine characters.`;
    expect(sentence("1")).toHaveLength(79);
    const lines = composeExchange([voice(`${sentence("1")} ${sentence("2")} ${sentence("3")}`), user("Go on.")], []);
    expect(lines).toEqual([
      { speaker: "voice", text: `${sentence("2")} ${sentence("3")}` },
      { speaker: "user", text: "Go on." },
    ]);
  });

  it("cuts one over-long voice sentence at a word boundary behind an ellipsis", () => {
    const long = `${"word ".repeat(60)}end?`; // 304 characters
    const [first] = composeExchange([voice(long), user("Yes.")], []);
    expect(first?.speaker).toBe("voice");
    expect(first?.text.startsWith("…word ")).toBe(true);
    expect(first?.text.endsWith("word end?")).toBe(true);
    expect(first?.text.length).toBeLessThanOrEqual(VOICE_RUN_MAX_CHARS);
  });

  it("bug: keeps a negated proposal the user answers, rather than dropping it as an echo of the say", () => {
    const says = ["I'll delete the old migration files."];
    expect(
      composeExchange([voice("Claude will delete the old migration files. Let's not delete them yet."), user("Yeah, agreed.")], says),
    ).toEqual([
      { speaker: "voice", text: "Let's not delete them yet." },
      { speaker: "user", text: "Yeah, agreed." },
    ]);
    expect(
      composeExchange([voice("Let's not delete the old migration files yet."), user("Yeah, agreed.")], says),
    ).toEqual([
      { speaker: "voice", text: "Let's not delete the old migration files yet." },
      { speaker: "user", text: "Yeah, agreed." },
    ]);
  });

  it("caps all voice text, dropping the oldest runs once a run does not fit", () => {
    // Each run is one 190-character sentence: two fit in 480, a third would not (570).
    const run = (n: string): string => `Question ${n} ${"x".repeat(178)}?`;
    expect(run("1")).toHaveLength(190);
    const lines = composeExchange(
      [voice(run("1")), user("one"), voice(run("2")), user("two"), voice(run("3")), user("three")],
      [],
    );
    expect(lines).toEqual([
      { speaker: "user", text: "one" },
      { speaker: "voice", text: run("2") },
      { speaker: "user", text: "two" },
      { speaker: "voice", text: run("3") },
      { speaker: "user", text: "three" },
    ]);
    const voiceChars = lines.filter((l) => l.speaker === "voice").reduce((n, l) => n + l.text.length, 0);
    expect(voiceChars).toBeLessThanOrEqual(VOICE_MAX_CHARS);
  });

  it("never drops or rewords the user's words, however long", () => {
    const words = "please ".repeat(200).trim();
    expect(composeExchange([voice("What next?"), user(words)], [])).toEqual([
      { speaker: "voice", text: "What next?" },
      { speaker: "user", text: words },
    ]);
  });
});
