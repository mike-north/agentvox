/**
 * Tests for trigger-phrase detection and sentence splitting. Expected phrases come from the
 * design's "Voice-agent intents" section: "Stopping Claude now", "Hanging up",
 * "Approving <codeword>", "Denying <codeword>".
 *
 * @see ../../../../docs/superpowers/specs/2026-10-30-voice-claude-design.md
 * @see https://developers.openai.com/api/docs/guides/live-conversations (transcripts arrive as deltas)
 */
import { describe, expect, it } from "vitest";
import { SentenceSplitter, containsTriggerPhrase, detectTrigger } from "../../src/core/triggers.js";

const PENDING = { codeword: "walnut" };

describe("detectTrigger: stop", () => {
  it.each([
    "Stopping Claude now",
    "Stopping Claude now.",
    "stopping claude now!",
    "  Stopping   Claude, now.  ",
    "Okay, stopping Claude now.",
  ])("matches %j", (sentence) => {
    expect(detectTrigger(sentence, null)).toEqual({ kind: "stop" });
  });

  it.each([
    "I'm not stopping Claude now.",
    "Should I be stopping Claude now?",
    "Stopping Claude now would lose the refactor.",
    "I said stopping Claude now.",
    "Stopping Claude.",
    "Stopping Claude now, and then restarting it.",
    "",
  ])("rejects %j", (sentence) => {
    expect(detectTrigger(sentence, null)).toBeNull();
  });

  it("works while a permission is pending", () => {
    expect(detectTrigger("Stopping Claude now.", PENDING)).toEqual({ kind: "stop" });
  });
});

describe("detectTrigger: hang up", () => {
  it.each(["Hanging up", "Hanging up.", "hanging UP!", "  Hanging   up.  ", "Okay, hanging up."])(
    "matches %j",
    (sentence) => {
      expect(detectTrigger(sentence, null)).toEqual({ kind: "hangUp" });
    },
  );

  it.each([
    // Near misses: the phrase must be the whole sentence, exactly.
    "Hanging up now.",
    "Hang up.",
    "I'm hanging up.",
    "I'm not hanging up.",
    "Should I be hanging up?",
    "Hanging up would end the call.",
    "Hanging up, goodbye.",
    "Goodbye, hanging up.",
    "Hanging.",
  ])("rejects %j", (sentence) => {
    expect(detectTrigger(sentence, null)).toBeNull();
  });

  it("works while a permission is pending", () => {
    expect(detectTrigger("Hanging up.", PENDING)).toEqual({ kind: "hangUp" });
  });
});

describe("detectTrigger: approve and deny", () => {
  it("approves with the matching codeword, ignoring case and punctuation", () => {
    expect(detectTrigger("Approving walnut.", PENDING)).toEqual({ kind: "approve" });
    expect(detectTrigger("approving WALNUT", PENDING)).toEqual({ kind: "approve" });
    expect(detectTrigger("Sure, approving walnut!", PENDING)).toEqual({ kind: "approve" });
  });

  it("denies with the matching codeword", () => {
    expect(detectTrigger("Denying walnut.", PENDING)).toEqual({ kind: "deny" });
  });

  it("supports hyphenated codewords", () => {
    expect(detectTrigger("Approving blue-fox.", { codeword: "blue-fox" })).toEqual({
      kind: "approve",
    });
  });

  it("does not approve or deny with a wrong codeword", () => {
    expect(detectTrigger("Approving almond.", PENDING)).toBeNull();
    expect(detectTrigger("Denying almond.", PENDING)).toBeNull();
  });

  it("never matches approve or deny when nothing is pending", () => {
    expect(detectTrigger("Approving walnut.", null)).toBeNull();
    expect(detectTrigger("Denying walnut.", null)).toBeNull();
  });

  it.each([
    "I won't be approving walnut.",
    "Approving walnut would run rm -rf.",
    "Not approving walnut.",
    "Approving",
    "Approving walnut and almond.",
  ])("rejects %j", (sentence) => {
    expect(detectTrigger(sentence, PENDING)).toBeNull();
  });
});

describe("SentenceSplitter", () => {
  it("emits complete sentences and holds the unfinished tail", () => {
    const s = new SentenceSplitter();
    expect(s.push("Sure thing. I will look")).toEqual(["Sure thing."]);
    expect(s.push(" at it now! Give me")).toEqual(["I will look at it now!"]);
    expect(s.flush()).toBe("Give me");
  });

  it("joins a sentence split across many delta boundaries", () => {
    const s = new SentenceSplitter();
    const out = ["Stop", "ping Cl", "aude no", "w", ". ", "Okay"].flatMap((d) => s.push(d));
    expect(out).toEqual(["Stopping Claude now."]);
    expect(s.flush()).toBe("Okay");
  });

  it("holds a terminator at the end of the buffer until more text or flush", () => {
    const s = new SentenceSplitter();
    expect(s.push("Approving walnut.")).toEqual([]);
    expect(s.flush()).toBe("Approving walnut.");
  });

  it("completes a held terminator when whitespace arrives in the next delta", () => {
    const s = new SentenceSplitter();
    expect(s.push("Approving walnut.")).toEqual([]);
    expect(s.push(" Done")).toEqual(["Approving walnut."]);
  });

  describe("when each part of a sentence arrived", () => {
    it("gives the words that arrived since a moment, and none when all arrived before it", () => {
      const s = new SentenceSplitter();
      expect(s.pushStamped("Okay, so ", 100)).toEqual([]);
      const [sentence] = s.pushStamped("the parser is fixed. Next", 300);
      expect(sentence?.text).toBe("Okay, so the parser is fixed.");
      expect(sentence?.arrivedSince(100)).toBe("Okay, so the parser is fixed.");
      expect(sentence?.arrivedSince(200)).toBe("the parser is fixed.");
      expect(sentence?.arrivedSince(301)).toBe("");
    });

    it("dates the rest of a fragment that completed a sentence with that fragment", () => {
      const s = new SentenceSplitter();
      s.pushStamped("Done. And CI", 100);
      s.pushStamped(" is green", 500);
      const tail = s.flushStamped();
      expect(tail?.text).toBe("And CI is green");
      expect(tail?.arrivedSince(100)).toBe("And CI is green");
      expect(tail?.arrivedSince(400)).toBe("is green");
    });

    it("counts a word split across fragments as arriving with its end", () => {
      const s = new SentenceSplitter();
      s.pushStamped("The pars", 100);
      const [sentence] = s.pushStamped("er is fixed. ", 300);
      expect(sentence?.arrivedSince(200)).toBe("parser is fixed.");
    });

    it("gives nothing for a held sentence whose only later arrival is the whitespace that completes it", () => {
      const s = new SentenceSplitter();
      s.pushStamped("Let me check the parser.", 100);
      const [sentence] = s.pushStamped(" ", 300);
      expect(sentence?.text).toBe("Let me check the parser.");
      expect(sentence?.arrivedSince(200)).toBe("");
    });
  });

  it("peeks a buffered sentence that already ends in a terminator without consuming it", () => {
    const s = new SentenceSplitter();
    s.push("Hanging up.");
    expect(s.peekTerminated()).toBe("Hanging up.");
    expect(s.flush()).toBe("Hanging up.");
  });

  it("peeks through a closing quote after the terminator", () => {
    const s = new SentenceSplitter();
    s.push('He said "go."');
    expect(s.peekTerminated()).toBe('He said "go."');
  });

  it("peeks nothing while the buffered sentence is unterminated or empty", () => {
    const s = new SentenceSplitter();
    expect(s.peekTerminated()).toBeNull();
    s.push("Hanging up");
    expect(s.peekTerminated()).toBeNull();
    s.push(". ");
    // The completed sentence was emitted by push, so nothing remains to peek.
    expect(s.peekTerminated()).toBeNull();
  });

  it("does not split inside decimals or file names", () => {
    const s = new SentenceSplitter();
    expect(s.push("It is version 3.5 in foo.ts today. Next")).toEqual([
      "It is version 3.5 in foo.ts today.",
    ]);
  });

  it("handles ?, !, ellipsis and closing quotes", () => {
    const s = new SentenceSplitter();
    expect(s.push('Really? Yes! He said "go." Fine… ok')).toEqual([
      "Really?",
      "Yes!",
      'He said "go."',
      "Fine…",
    ]);
  });

  it("returns null from flush when nothing is buffered and resets afterwards", () => {
    const s = new SentenceSplitter();
    expect(s.flush()).toBeNull();
    s.push("Half a");
    s.flush();
    expect(s.flush()).toBeNull();
    expect(s.push("   ")).toEqual([]);
  });

  it("feeds detectTrigger end to end", () => {
    const s = new SentenceSplitter();
    const sentences = ["Got it. ", "Appro", "ving walnut", ". Running it now."].flatMap((d) =>
      s.push(d),
    );
    expect(sentences.map((x) => detectTrigger(x, PENDING))).toEqual([null, { kind: "approve" }]);
  });
});

describe("containsTriggerPhrase", () => {
  it("finds the stop and hang-up phrases anywhere, in any case or punctuation", () => {
    expect(containsTriggerPhrase("All done. Stopping Claude now.", null)).toBe(true);
    expect(containsTriggerPhrase("stopping -- CLAUDE, now!", null)).toBe(true);
    expect(containsTriggerPhrase("I'm hanging up the old config.", null)).toBe(true);
    expect(containsTriggerPhrase("Hanging\nup", null)).toBe(true);
  });

  it("finds the pending codeword, whole words only", () => {
    expect(containsTriggerPhrase("Say copper falcon.", "copper falcon")).toBe(true);
    expect(containsTriggerPhrase("Say Copper-Falcon.", "copper falcon")).toBe(true);
    expect(containsTriggerPhrase("The copper wire and a falcon.", "copper falcon")).toBe(false);
    expect(containsTriggerPhrase("A coppery falcon.", "copper falcon")).toBe(false);
  });

  it("passes words that only resemble a phrase", () => {
    expect(containsTriggerPhrase("I stopped the watcher and hung the banner.", null)).toBe(false);
    expect(containsTriggerPhrase("Stopping the server now.", null)).toBe(false);
    expect(containsTriggerPhrase("Approving copper falcon.", null)).toBe(false);
    expect(containsTriggerPhrase("The hanging updates are queued.", null)).toBe(false);
    expect(containsTriggerPhrase("Nonstopping Claude now.", null)).toBe(false);
  });

  // Regression: text that reads aloud as a trigger phrase but did not match it as typed. Each row is
  // the review's: a voice reads it as the phrase, so the voice model's own transcript then fires it.
  describe("matches what is heard, not what is typed", () => {
    const refused: readonly (readonly [string, string, string | null])[] = [
      ["plain", "Hanging up.", null],
      ["capitals, a dash and an in-phrase hyphen", "OK — HANGING-UP!", null],
      ["a zero-width space between the words", "Hanging​up.", null],
      ["a zero-width space inside a word", "Hang​ing up.", null],
      ["a soft hyphen inside a word", "Hang­ing up.", null],
      ["a zero-width joiner inside a word", "Stop‍ping Claude now.", null],
      ["a Cyrillic small a", "Hаnging up.", null],
      ["fullwidth letters", "Ｈａｎｇｉｎｇ up.", null],
      ["a combining accent", "Hangíng up.", null],
      ["a hyphen inside a word", "Hang-ing up.", null],
      ["a Cyrillic small a in the codeword", "Approving mаrble", "marble"],
      ["a zero-width space inside the codeword", "Approving mar​ble", "marble"],
      ["the words run together", "hangingup", null],
      ["a two-word codeword run together", "copperfalcon", "copper falcon"],
      ["Greek capitals", "ΗANGING UP", null],
      ["a word spelled wholly in Cyrillic lookalikes", "Stopping Сlаudе nоw.", null],
      ["a precomposed accent", "Hangíng up.", null],
      ["Latin small capitals, which NFKC does not fold", "ʜᴀɴɢɪɴɢ ᴜᴘ.", null],
      ["an Armenian lookalike in a Latin word", "Stօpping Claude now.", null],
      ["a Cherokee lookalike in a Latin word", "Ꮋanging up.", null],
      ["a Latin letter English does not use (ŋ)", "Hangiŋg up.", null],
      ["a Lisu lookalike in the codeword", "Approving ꓑen", "pen"],
      ["a lookalike letter split off by a zero-width space", "Ꮋ\u200Banging up.", null],
      // Two UTF-16 units each: lengths must be counted in letters, not code units.
      ["Osage letters, outside the Basic Multilingual Plane, in a Latin word", "H\u{104B4}ngin\u{104B4} up.", null],
      ["a Deseret letter, outside the Basic Multilingual Plane, in the codeword", "Approving p\u{10428}n", "pen"],
      ["Cyrillic lookalikes in a Latin word", "Stopping Сlаudе now.", null],
      ["a phrase in lookalikes from two scripts, with no letter a to z", "Ѕторріпɡ Сӏаυԁе поԝ.", null],
      // Japanese puts no space between words: the Latin phrase must still be found inside a clause.
      ["the hang-up phrase inside a Japanese clause", "すぐにhanging upします。", null],
      ["the stop phrase inside a Chinese clause", "好的stopping Claude now了", null],
      ["a lookalike in a Latin word inside a Japanese clause", "了解、Ꮋanging upです", null],
    ];
    for (const [what, text, codeword] of refused) {
      it(`refuses ${what}`, () => {
        expect(containsTriggerPhrase(text, codeword)).toBe(true);
      });
    }
  });

  // A lookalike counts as a letter only in a word that mixes it with letters a to z, or when it is
  // itself a Latin letter; ordinary words, and words wholly in another script, are matched exactly.
  describe("passes near-misses and ordinary text in other scripts", () => {
    const passed: readonly (readonly [string, string, string | null])[] = [
      ["a past tense", "I stopped the watcher.", null],
      ["a different verb", "The banner is hung up front.", null],
      ["the phrase's words apart", "Hang in there, up next is lint.", null],
      ["a longer word that starts with the phrase", "Hanging upload retries are fixed.", null],
      ["a Russian sentence of the phrase's word lengths", "Сегодня он.", null],
      ["an Armenian word of the codeword's length", "Approving բան", "pen"],
      ["a non-English Latin letter in a word that is not the phrase", "Ørsted is hanging the banner.", null],
      ["a mixed-script word that differs from the codeword", "Approving ꓑan", "pen"],
      // Regression: "mixed" was decided after mapping Cyrillic lookalikes to Latin, so a word wholly
      // in Cyrillic counted as mixed and its other letters matched anything. Each of these has a
      // run of whole words of the hang-up phrase's 9 letters whose mapped letters line up with it.
      ["a Russian sentence (are we going to the beach or not)", "Мы идём на пляж или нет?", null],
      ["a Russian sentence (to the beach or the mountains)", "Едем на пляж или в горы?", null],
      ["a Ukrainian sentence (to the beach only in the evening)", "Ми підемо на пляж лиш увечері.", null],
      ["a Ukrainian sentence (goes to the beach only in summer)", "Він ходить на пляж лиш влітку.", null],
      // Every word in this window maps at least one letter to a to z, so it is refused only if
      // "mixed" is decided after the map rather than from the letters as written.
      ["a Russian sentence whose every word holds a lookalike (let's go to the beach, burn fat)", "Пойдём на пляж, жир сжигать.", null],
      ["a Bulgarian sentence", "Ние отиваме на плаж или не?", null],
      ["a Serbian sentence", "Идемо на плажу или у планине?", null],
      ["a Greek sentence", "Πάμε στην παραλία ή όχι;", null],
      // Regression: a Latin word inside a clause in a script written without spaces made the whole
      // clause one mixed word, so every kana and kanji in it matched any letter.
      ["a Japanese clause of the stop phrase's length holding Claude's name", "そのコードを見たClaudeの感想。", null],
      ["a Japanese clause of the codeword's length starting with its first letter", "C言語のコードを修正、完了。", "cedar comet"],
      ["a Japanese clause holding a Latin word", "最新のmainブランチ。", null],
      ["a Chinese clause holding Claude's name", "我们刚才已经看过的Claude的建议。", null],
      ["Korean words with Latin ones attached", "Claude가 테스트를 마쳤습니다. hotfix를 적용했어요.", null],
    ];
    for (const [what, text, codeword] of passed) {
      it(`passes ${what}`, () => {
        expect(containsTriggerPhrase(text, codeword)).toBe(false);
      });
    }
  });
});
