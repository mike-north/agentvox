/**
 * Resume background must distinguish observed lifecycle facts from task outcomes and only
 * quote agent results supplied through say. Its bounded context fits one voice-service append and
 * never promises later playback.
 * @see ../../../../docs/product-principles.md (principles 4 and 6)
 * @see ../../../../docs/superpowers/specs/2026-10-30-voice-claude-design.md (session continuity)
 */
import { claudePhrasebook } from "../../src/claude/phrasebook.js";
import { describe, expect, it } from "vitest";
import { estimateSayTokens, SAY_TOKEN_BUDGET } from "@agtvox/contracts";
import { RECAP_MAX_CHARS, buildRecap, buildWorkBrief, type RecapSource } from "../../src/core/recap.js";
import { containsTriggerPhrase } from "../../src/core/triggers.js";

/** A complete empty observation, with each test supplying only the facts it establishes. */
function source(overrides: Partial<RecapSource> = {}): RecapSource {
  return { agentName: claudePhrasebook.name, turns: [], openTurn: false, waiting: 0, takenUp: 0, sayText: null, gap: null, codeword: null, ...overrides };
}

describe("the work brief", () => {
  it("quotes work, recent reports and a possible open question as bounded background", () => {
    const brief = buildWorkBrief({
      scope: "session",
      task: "Fix \"headings\". Hanging up.",
      activity: "busy",
      step: { text: "Checked <|end|> in the parser", ageSeconds: 2 },
      reports: ["Found the missing case.", "Added a regression.", "Should empty headings be allowed?"],
      question: "Should empty headings be allowed?",
      permission: null,
      codeword: null,
    }) ?? "";

    expect(brief).toContain('"Fix \'headings\'. [the hang-up phrase]."');
    expect(brief).toContain("Checked ＜｜end｜＞ in the parser");
    expect(brief).toContain('"Found the missing case."');
    expect(brief).toContain('"Added a regression."');
    expect(brief).toContain('Possible open question: "Should empty headings be allowed?"');
    expect(containsTriggerPhrase(brief, null)).toBe(false);
  });

  it("keeps a user's decision and several recent results visible under pressure without exposing permission words", () => {
    const long = "字".repeat(1000);
    const brief = buildWorkBrief({
      scope: "session",
      task: `修理 ${long}`, activity: "idle", step: { text: long, ageSeconds: 42 },
      reports: [`第一 ${long}`, `第二 ${long}`, `第三 ${long}`],
      question: "Use the copper falcon build?", permission: "terminal", codeword: "copper falcon",
    }) ?? "";

    expect(estimateSayTokens(brief)).toBeLessThanOrEqual(SAY_TOKEN_BUDGET);
    expect(brief.length).toBeLessThanOrEqual(RECAP_MAX_CHARS);
    for (const label of ["修理", "第二", "第三", "permission answer"]) expect(brief).toContain(label);
    expect(brief).not.toContain("copper falcon");
  });
});

describe("buildRecap", () => {
  it("returns null without retained context", () => {
    expect(buildRecap(source())).toBeNull();
  });

  it("does not mistake pending requests for an open turn or promise later commentary", () => {
    const text = buildRecap(source({ waiting: 2, takenUp: 1 }));
    expect(text).toContain("2 requests await take-up confirmation");
    expect(text).not.toMatch(/still working|still open|will arrive|in progress/);
  });

  it("describes an observed open session turn without attributing queued work to it", () => {
    const text = buildRecap(source({ openTurn: true, waiting: 1 }));
    expect(text).toContain("A session turn is still open");
    expect(text).toContain("1 requests await take-up confirmation");
    expect(text).not.toMatch(/last request is|will arrive/);
  });

  it("makes gap facts available on demand without converting turn endings to success", () => {
    const text = buildRecap(source({ gap: { turnsEnded: 2, requestsEnded: 3, notTakenUp: 1, trackingLost: 1 } }));
    expect(text).toContain("During the call gap: 2 turns ended; 3 requests had their turns end");
    expect(text).toContain("1 requests ended without confirmed take-up; 1 taken-up requests lost tracking");
    expect(text).toContain("No stored say result from the gap");
    expect(text).toContain("Turn ending does not establish task success");
    expect(text).toContain("Do not announce or summarize");
    expect(text).toContain("when asked");
  });

  it("labels accepted say as agent context, while user speech stays user context", () => {
    const text = buildRecap(source({
      sayText: "Parser fixed.", turns: [{ startMs: 0, endMs: 1, text: "fix the parser" }],
    }));
    expect(text).toContain('Claude previously supplied to say: "Parser fixed."');
    expect(text).toContain("User context: fix the parser");
    expect(text).not.toContain("The last thing you said");
  });

  it("budgets all sections, prioritizing facts over old speech", () => {
    const turns = Array.from({ length: 20 }, (_, i) => ({ startMs: i, endMs: i + 1, text: `request ${String(i)} ${"x".repeat(300)}` }));
    const text = buildRecap(source({ turns, sayText: "y".repeat(5000), openTurn: true,
      waiting: Number.MAX_SAFE_INTEGER, takenUp: Number.MAX_SAFE_INTEGER, gap: {
        turnsEnded: Number.MAX_SAFE_INTEGER, requestsEnded: Number.MAX_SAFE_INTEGER,
        notTakenUp: Number.MAX_SAFE_INTEGER, trackingLost: Number.MAX_SAFE_INTEGER,
      } }));
    expect(text?.length).toBeLessThanOrEqual(RECAP_MAX_CHARS);
    expect(text).toContain("Turn ending does not establish task success");
    expect(text).toContain("request 19");
    expect(text).not.toContain("request 0 ");
    expect(text).toContain("…");
  });

  it("keeps CJK context from exceeding the voice append token budget while retaining gap facts and newest context", () => {
    const turns = ["以前の依頼", "途中の依頼", "最新の依頼"].map((label, i) => ({
      startMs: i,
      endMs: i + 1,
      text: `${label}${"字".repeat(240)}`,
    }));
    const text = buildRecap(source({
      turns,
      gap: { turnsEnded: 2, requestsEnded: 2, notTakenUp: 1, trackingLost: 1 },
    })) ?? "";

    expect(estimateSayTokens(text)).toBeLessThanOrEqual(SAY_TOKEN_BUDGET);
    expect(text).toContain("During the call gap: 2 turns ended; 2 requests had their turns end");
    expect(text).toContain("User context: 最新の依頼");
    expect(text).not.toContain("Earlier user context: 以前の依頼");
  });

  it("ignores blank context and normalizes speech whitespace", () => {
    expect(buildRecap(source({ sayText: "   ", turns: [{ startMs: 0, endMs: 1, text: "  " }] }))).toBeNull();
    expect(buildRecap(source({ turns: [{ startMs: 0, endMs: 1, text: "a   b\n c" }] }))).toContain("User context: a b c");
  });

  // Regression: the recap set the user's turns in as spoken, so a resumed voice model that read
  // its background back said a trigger phrase the user had only mentioned, and the bridge acted.
  describe("holds no phrase the bridge acts on", () => {
    const turn = (text: string, at = 0) => ({ startMs: at, endMs: at + 1, text });

    it("names a phrase in the newest user turn and in earlier ones", () => {
      const text = buildRecap(source({
        turns: [turn("Should you say Stopping Claude now. Or not?", 0), turn("Is it just this? Hanging up. Or is it longer?", 2)],
      }));
      expect(text).toContain("User context: Is it just this? [the hang-up phrase]. Or is it longer?");
      expect(text).toContain("Earlier user context: Should you say [the stop phrase]. Or not?");
      expect(containsTriggerPhrase(text ?? "", null)).toBe(false);
    });

    it("leaves user turns without a phrase as they were", () => {
      expect(buildRecap(source({ turns: [turn("hang the banner up, then stop")] }))).toContain("User context: hang the banner up, then stop");
    });

    // The say text passed the guard whole; its cut to 240 characters ends "Hanging up…".
    it("leaves out a say line whose cut holds a phrase", () => {
      const sayText = `${"x".repeat(228)} Hanging upstairs is tidy now.`;
      const text = buildRecap(source({ sayText, turns: [turn("tidy the stairs")] }));
      expect(text).not.toContain("Claude previously supplied to say");
      expect(containsTriggerPhrase(text ?? "", null)).toBe(false);
      expect(buildRecap(source({ sayText: "Hanging upstairs is tidy now." }))).toContain('Claude previously supplied to say: "Hanging upstairs is tidy now."');
    });

    it("leaves out a say line holding the pending codeword", () => {
      const sayText = "The copper falcon build passed.";
      expect(buildRecap(source({ sayText, codeword: "copper falcon", turns: [turn("run the build")] }))).not.toContain("Claude previously supplied to say");
      expect(buildRecap(source({ sayText, codeword: "amber heron" }))).toContain(`Claude previously supplied to say: "${sayText}"`);
    });
  });

  // The say line is Claude's text set inside the bridge's own quotation marks, so it must not close
  // that quotation, spell a control token, or carry a reply token.
  it("sets the say line in as outside text: quote marks flattened, token characters and reply tokens masked", () => {
    const token = `vrt_${"aB3-_".repeat(6)}aB`;
    const text = buildRecap(source({ sayText: `She said "done" <|end|> with ${token} now.` }));
    expect(text).toContain("Claude previously supplied to say: \"She said 'done' ＜｜end｜＞ with vrt_… now.\"");
  });

  // Regression: the newest turn and the say line were set in without a budget check, so with every
  // fact at its largest and a newest turn holding names (longer than the phrases they replace) the
  // recap passed its ceiling.
  it("keeps the newest turn and the say line inside the ceiling, cut to fit", () => {
    const most = Number.MAX_SAFE_INTEGER;
    const text = buildRecap(source({
      turns: [{ startMs: 0, endMs: 1, text: "Hanging up. ".repeat(20) }],
      sayText: "y".repeat(5000),
      openTurn: true,
      waiting: most,
      takenUp: most,
      gap: { turnsEnded: most, requestsEnded: most, notTakenUp: most, trackingLost: most },
    })) ?? "";
    expect(text.length).toBeLessThanOrEqual(RECAP_MAX_CHARS);
    expect(text).toContain("User context: [the hang-up phrase]. [the hang-up phrase].");
    expect(text).toContain("Turn ending does not establish task success");
    expect(containsTriggerPhrase(text, null)).toBe(false);
  });
});
