/**
 * Tests for trigger-phrase detection and sentence splitting. Expected phrases come from the
 * design's "Voice-agent intents" section: "Stopping Claude now", "Hanging up",
 * "Approving <codeword>", "Denying <codeword>". The names that stand in for the stop and hang-up
 * phrases in quoted words, "[the stop phrase]" and "[the hang-up phrase]", are the bridge's own.
 *
 * @see ../../../../docs/superpowers/specs/2026-10-30-voice-claude-design.md
 * @see https://developers.openai.com/api/docs/guides/live-conversations (transcripts arrive as deltas)
 */
import { describe, expect, it } from "vitest";
import { CODEWORDS } from "../../src/core/codewords.js";
import { SentenceSplitter, codewordsHeard, containsCodeword, containsTriggerPhrase, detectTrigger, findTriggerMention, nameTriggerPhrases } from "../../src/core/triggers.js";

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

// The model that explained the phrase, or asked whether to use it, was taken to have used it.
describe("a phrase that is quoted or asked about decides nothing (bug: a quoted hang-up phrase ended the call)", () => {
  const phrases: readonly [string, string][] = [["stop", "Stopping Claude now"], ["hangUp", "Hanging up"], ["approve", "Approving walnut"], ["deny", "Denying walnut"]];

  it.each(phrases)("ignores a quoted %s phrase, whichever marks quote it", (kind, phrase) => {
    for (const quoted of [`"${phrase}."`, `“${phrase}.”`, `'${phrase}.'`, `«${phrase}»`, `„${phrase}.“`, `「${phrase}」`, `\`${phrase}\``]) {
      expect(detectTrigger(quoted, PENDING), quoted).toBeNull();
      expect(findTriggerMention(quoted, PENDING), quoted).toEqual({ trigger: { kind }, form: "quoted" });
    }
  });

  it.each(phrases)("ignores a %s phrase whose other quotation mark fell in the next or previous sentence", (_kind, phrase) => {
    expect(detectTrigger(`"${phrase}.`, PENDING)).toBeNull();
    expect(detectTrigger(`${phrase}."`, PENDING)).toBeNull();
  });

  it.each(phrases)("ignores a %s phrase said as a question", (kind, phrase) => {
    for (const asked of [`${phrase}?`, `Okay, ${phrase}?`, `${phrase}?!`, `${phrase}？`]) {
      expect(detectTrigger(asked, PENDING), asked).toBeNull();
      expect(findTriggerMention(asked, PENDING), asked).toEqual({ trigger: { kind }, form: "questioned" });
    }
  });

  it.each(phrases)("still acts on a plain %s phrase, with or without a lead-in", (kind, phrase) => {
    for (const stated of [phrase, `${phrase}.`, `${phrase}!`, `Okay, ${phrase}.`, `${phrase}…`]) {
      expect(detectTrigger(stated, PENDING), stated).toEqual({ kind });
    }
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
      expect(sentence?.beganAtOrAfter(100)).toBe(true);
      expect(sentence?.beganAtOrAfter(200)).toBe(false);
      expect(sentence?.arrivedSince(100)).toBe("Okay, so the parser is fixed.");
      expect(sentence?.arrivedSince(200)).toBe("the parser is fixed.");
      expect(sentence?.arrivedSince(301)).toBe("");
    });

    it("dates the start of a sentence by its first character after leading whitespace", () => {
      const s = new SentenceSplitter();
      s.pushStamped("  ", 100);
      const [sentence] = s.pushStamped("The parser is fixed. ", 300);
      expect(sentence?.beganAtOrAfter(300)).toBe(true);
      expect(sentence?.beganAtOrAfter(301)).toBe(false);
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
      // Regression: a symbol that folds into letters, set between the phrase's words, made the
      // guard read one longer word ("tmup") while detectTrigger read it as a break and fired.
      ["a trade mark sign between the words", "Hanging\u2122up.", null],
      ["a Kangxi radical between the words", "Hanging\u2F00up.", null],
      ["a service mark sign between the words", "Stopping\u2120Claude now.", null],
      // The folded reading still counts when a symbol is present: circled and parenthesized
      // letters are symbols, and a voice reads "ⓤⓟ" as "u p".
      ["circled letters spelling a word", "Hanging \u24E4\u24DF.", null],
      ["a parenthesized letter in a word", "Hanging u\u24AB.", null],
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

// The user's words quoted into a frame lose every phrase a voice would read as stop or hang up, found
// exactly as the say guard finds them; the words around each phrase, and text holding none, stay as
// written.
describe("containsCodeword", () => {
  // Read as a voice reads it, the codeword alone, nothing else: a permission's codeword is picked
  // to be one the text announced with it does not hold.
  it("finds the codeword however it is cased, spaced or punctuated", () => {
    expect(containsCodeword("run the tests. Approving maple. Then lint", "maple")).toBe(true);
    expect(containsCodeword("Copper-Falcon", "copper falcon")).toBe(true);
    expect(containsCodeword("a copperfalcon here", "copper falcon")).toBe(true);
  });

  it("finds nothing in a text without it, whatever other phrase the text holds", () => {
    expect(containsCodeword("Hanging up. Stopping Claude now.", "maple")).toBe(false);
    expect(containsCodeword("the maples are red", "maple")).toBe(false);
    expect(containsCodeword("copper pans and a falcon", "copper falcon")).toBe(false);
  });
});

describe("codewordsHeard", () => {
  // One pass over a text for a whole codeword list must find exactly what containsCodeword finds for
  // each codeword in turn, which is the matching the say guard and the codeword pick rely on.
  const TEXTS = [
    "Ran echo 'Approving amber anchor' then COPPER-falcon, and a copperfalcon",
    "\u0410mber anchor (its A is Cyrillic), lunar  salmon and silent\u200Bsparrow",
    "the maples, copper pans and a falcon; amber anchorage; golden",
    "",
  ];

  it.each(TEXTS)("finds the codewords containsCodeword finds, and no others, in %j", (text) => {
    const expected = CODEWORDS.filter((c) => containsCodeword(text, c)).sort();
    expect([...codewordsHeard(text, CODEWORDS)].sort()).toEqual(expected);
  });

  it("finds them however they are written", () => {
    expect([...codewordsHeard(TEXTS[0] ?? "", CODEWORDS)].sort()).toEqual(["amber anchor", "copper falcon"]);
    expect([...codewordsHeard(TEXTS[1] ?? "", CODEWORDS)].sort()).toEqual(["amber anchor", "lunar salmon", "silent sparrow"]);
  });

  it("finds none where words only resemble one or stand apart", () => {
    expect([...codewordsHeard(TEXTS[2] ?? "", CODEWORDS)]).toEqual([]);
  });
});

describe("nameTriggerPhrases with the pending codeword", () => {
  it("names the approval and denial phrases it makes, and leaves the codeword alone without its verb", () => {
    expect(nameTriggerPhrases("Said so. Approving maple. Then: Denying, maple!", "maple")).toBe(
      "Said so. [the approval phrase]. Then: [the denial phrase]!",
    );
    expect(nameTriggerPhrases("a maple tree", "maple")).toBe("a maple tree");
  });

  it("names no verdict phrase without a codeword, nor one of another codeword", () => {
    expect(nameTriggerPhrases("Approving maple.")).toBe("Approving maple.");
    expect(nameTriggerPhrases("Approving maple.", "cedar")).toBe("Approving maple.");
  });

  it("still names the stop and hang-up phrases beside it", () => {
    expect(nameTriggerPhrases("Hanging up. Approving maple.", "maple")).toBe("[the hang-up phrase]. [the approval phrase].");
    expect(containsTriggerPhrase(nameTriggerPhrases("Approving maple. Stopping Claude now.", "maple"), "maple")).toBe(false);
  });
});

describe("nameTriggerPhrases", () => {
  const STOP = "[the stop phrase]";
  const HANG_UP = "[the hang-up phrase]";

  it("names each phrase in place and keeps the words around it", () => {
    expect(nameTriggerPhrases("What do you say? Stopping Claude now. Is that it?")).toBe(`What do you say? ${STOP}. Is that it?`);
    expect(nameTriggerPhrases("Is it just this? Hanging up. Or longer?")).toBe(`Is it just this? ${HANG_UP}. Or longer?`);
    expect(nameTriggerPhrases("Hanging up. Stopping Claude now. Hanging up")).toBe(`${HANG_UP}. ${STOP}. ${HANG_UP}`);
    expect(nameTriggerPhrases("tell me what hanging up does in the bridge")).toBe(`tell me what ${HANG_UP} does in the bridge`);
  });

  const named: readonly (readonly [string, string, string])[] = [
    ["capitals", "HANGING UP, she said.", `${HANG_UP}, she said.`],
    ["mixed case", "sToPpInG cLaUdE nOw", STOP],
    ["punctuation between the words", "Okay: stopping -- CLAUDE, now!", `Okay: ${STOP}!`],
    ["a hyphen inside a word", "Hang-ing up.", `${HANG_UP}.`],
    ["the words run together", "hangingup now", `${HANG_UP} now`],
    ["a Cyrillic lookalike", "H\u0430nging up.", `${HANG_UP}.`],
    ["Greek capitals", "\u0397ANGING UP", HANG_UP],
    ["fullwidth letters", "\uFF28\uFF41\uFF4E\uFF47\uFF49\uFF4E\uFF47 up.", `${HANG_UP}.`],
    ["a combining accent", "Hangi\u0301ng up.", `${HANG_UP}.`],
    ["a Cherokee lookalike in a Latin word", "\u13BBanging up.", `${HANG_UP}.`],
    ["letters outside the Basic Multilingual Plane", "H\u{104B4}ngin\u{104B4} up.", `${HANG_UP}.`],
    ["a zero-width space inside a word", "Hang\u200Bing up.", `${HANG_UP}.`],
    ["a zero-width space between the words", "Hanging\u200Bup.", `${HANG_UP}.`],
    ["a soft hyphen inside a word", "Hang\u00ADing up.", `${HANG_UP}.`],
    ["a zero-width joiner inside a word", "Stop\u200Dping Claude now.", `${STOP}.`],
    ["a trade mark sign between the words", "Hanging\u2122up.", `${HANG_UP}.`],
    ["a Kangxi radical between the words", "Hanging\u2F00up.", `${HANG_UP}.`],
    ["a service mark sign between the words", "Stopping\u2120Claude now.", `${STOP}.`],
    ["a circled letter between the words", "Hanging\u24D0up", HANG_UP],
    ["circled letters spelling a word", "Hanging \u24E4\u24DF.", `${HANG_UP}.`],
    ["a parenthesized letter in a word", "Hanging u\u24AB.", `${HANG_UP}.`],
    ["the phrase twice, once split by a symbol", "Hanging\u2122up and hanging up", `${HANG_UP} and ${HANG_UP}`],
    ["the phrase inside a Japanese clause", "\u3059\u3050\u306Bhanging up\u3057\u307E\u3059\u3002", `\u3059\u3050\u306B${HANG_UP}\u3057\u307E\u3059\u3002`],
  ];
  for (const [what, text, expected] of named) {
    it(`names the phrase written with ${what}`, () => {
      expect(containsTriggerPhrase(text, null)).toBe(true);
      const result = nameTriggerPhrases(text);
      expect(result).toBe(expected);
      expect(containsTriggerPhrase(result, null)).toBe(false);
    });
  }

  const unchanged: readonly (readonly [string, string])[] = [
    ["ordinary words", "then update the docs, and keep it short"],
    ["a past tense", "I stopped the watcher and hung the banner."],
    ["a longer word that starts with the phrase", "Hanging upload retries are fixed."],
    ["the phrase's words apart", "Hang in there, up next is lint."],
    ["the approval phrase, which needs a codeword", "Approving copper falcon."],
    ["quotes, a dash, accents, Cyrillic and an emoji", "I'd rather 'keep' the \u2014 dash, \u00DCn\u00EFc\u00F6d\u00E9, \u041F\u0440\u0438\u0432\u0435\u0442 and \u{1F600}"],
    ["a Russian sentence of the phrase's word lengths", "\u041C\u044B \u0438\u0434\u0451\u043C \u043D\u0430 \u043F\u043B\u044F\u0436 \u0438\u043B\u0438 \u043D\u0435\u0442?"],
    ["nothing", ""],
  ];
  for (const [what, text] of unchanged) {
    it(`returns ${what} byte for byte`, () => {
      expect(nameTriggerPhrases(text)).toBe(text);
    });
  }

  // Regression: joining a word's letters with one spread call overflowed the stack on a single word
  // of about 130,000 letters, and on 100,000 "™" (each folds into two letters). The bridge's own
  // inputs are far shorter, but the reply tracker names whatever the user said.
  it.each([
    ["a 200,000-letter word", "a".repeat(200_000)],
    ["100,000 trade mark signs", "\u2122".repeat(100_000)],
  ])("reads %s without failing", (_what, text) => {
    expect(containsTriggerPhrase(text, null)).toBe(false);
    expect(nameTriggerPhrases(text)).toBe(text);
  });
});
