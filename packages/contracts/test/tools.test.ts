/**
 * Tests for the `say` tool's contract: the input both the MCP tool and `vox say` accept, and the
 * bridge's answer to an accepted call.
 *
 * @see https://modelcontextprotocol.io/specification/2025-06-18/server/tools#tool (inputSchema)
 * @see https://json-schema.org/draft/2020-12/json-schema-validation#section-6.3.1 (maxLength)
 */
import { describe, expect, it } from "vitest";
import {
  doctorInputSchema,
  readyInputSchema,
  readyRequestSchema,
  readyResultSchema,
  estimateSayTokens,
  SAY_TOKEN_BUDGET,
  sayTooManyTokensMessage,
  SAY_EMPTY_MESSAGE,
  SAY_MAX_CHARS,
  SAY_OUTCOMES,
  SAY_RESULT_TEXT,
  sayInputSchema,
  sayResultSchema,
  sayTooLongMessage,
} from "../src/index.js";

/** Ordinary English filled to exactly `length` code points. */
function english(length: number): string {
  const sentence =
    "I ran the full test suite and everything passes, so I pushed the branch and opened the pull request. " +
    "One decision is yours: the cache can live in memory, which is simple but forgets on restart, or in a file, which survives a restart but needs cleanup. ";
  return sentence.repeat(Math.ceil(length / sentence.length)).slice(0, length).trimEnd().padEnd(length, "x");
}

describe("say input", () => {
  it("accepts one short sentence and trims it", () => {
    expect(sayInputSchema.parse({ text: "  Tests pass.  " })).toEqual({ text: "Tests pass." });
  });

  it("rejects blank text with the shared empty-text reason", () => {
    const result = sayInputSchema.safeParse({ text: "   " });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(SAY_EMPTY_MESSAGE);
  });

  // Six sentences at about 25 words each is roughly 900 characters.
  it("rejects text longer than 900 characters", () => {
    expect(SAY_MAX_CHARS).toBe(900);
    expect(sayInputSchema.safeParse({ text: english(901) }).success).toBe(false);
    expect(sayInputSchema.safeParse({ text: english(900) }).success).toBe(true);
  });

  it("counts the limit in code points, so the refusal names the code-point length of emoji text", () => {
    const result = sayInputSchema.safeParse({ text: "🙂".repeat(901) });
    expect(result.error?.issues[0]?.message).toBe("say text is 901 characters; the limit is 900");
    expect(sayTooLongMessage(901)).toBe("say text is 901 characters; the limit is 900");
  });

  it("reports only the length when text is both over the cap and over the token budget", () => {
    const result = sayInputSchema.safeParse({ text: "!".repeat(901) });
    expect(result.error?.issues.map((i) => i.message)).toEqual([sayTooLongMessage(901)]);
  });
});

describe("say input: the voice model's append limit", () => {
  // Bug: `say` counted characters, but the voice model refuses an append over 500 tokens, so
  // 900 characters of punctuation passed `say` and was then dropped: Claude was told it was spoken
  // and the user heard nothing.
  it("regression: refuses 900 characters of punctuation, which pass the character cap but not the append limit", () => {
    const text = "!?;:,.-_=+*/#@%&".repeat(60).slice(0, 900);
    expect(text).toHaveLength(900);
    const result = sayInputSchema.safeParse({ text });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(sayTooManyTokensMessage(estimateSayTokens(text)));
  });

  it("accepts 900 characters of ordinary English", () => {
    expect(sayInputSchema.safeParse({ text: english(900) }).success).toBe(true);
  });

  it("refuses 900 digits", () => {
    const result = sayInputSchema.safeParse({ text: "4".repeat(900) });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain("shorten it");
  });

  it("refuses a clearly over-limit emoji reply and a clearly over-limit CJK reply", () => {
    expect(sayInputSchema.safeParse({ text: "🙂".repeat(400) }).success).toBe(false);
    expect(sayInputSchema.safeParse({ text: "漢".repeat(400) }).success).toBe(false);
  });

  // Emoji are four UTF-8 bytes each, priced at 3.6 tokens: 125 emoji are exactly the 450 budget
  // (and 500 bytes, the API limit), and a 126th is over it.
  it("accepts 125 emoji, the most the budget allows, and refuses 126", () => {
    expect(estimateSayTokens("🙂".repeat(125))).toBe(SAY_TOKEN_BUDGET);
    expect(sayInputSchema.safeParse({ text: "🙂".repeat(125) }).success).toBe(true);
    const result = sayInputSchema.safeParse({ text: "🙂".repeat(126) });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(sayTooManyTokensMessage(Math.ceil(126 * 3.6)));
  });

  it("accepts a short emoji reply and a short CJK reply", () => {
    expect(sayInputSchema.safeParse({ text: "🙂".repeat(20) }).success).toBe(true);
    expect(sayInputSchema.safeParse({ text: "漢".repeat(40) }).success).toBe(true);
  });

  // The boundary of the estimate, built by hand: English filler, then ASCII punctuation, which
  // costs exactly one token each.
  it("accepts a mixed text whose estimate is exactly the budget and refuses one token more", () => {
    const prefix = english(300);
    const room = SAY_TOKEN_BUDGET - estimateSayTokens(prefix);
    expect(room).toBeGreaterThan(0);
    const atBudget = `${prefix}${"!".repeat(room)}`;
    const overBudget = `${atBudget}!`;
    expect(estimateSayTokens(atBudget)).toBe(SAY_TOKEN_BUDGET);
    expect(sayInputSchema.safeParse({ text: atBudget }).success).toBe(true);
    const result = sayInputSchema.safeParse({ text: overBudget });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(sayTooManyTokensMessage(SAY_TOKEN_BUDGET + 1));
  });

  it("estimates the trimmed text, not the padding around it", () => {
    const padded = `  ${english(100)}\n\n   `;
    expect(sayInputSchema.parse({ text: padded }).text).toBe(english(100));
  });

  it("leaves empty text to the empty-text reason alone", () => {
    const result = sayInputSchema.safeParse({ text: "   " });
    expect(result.error?.issues.map((i) => i.message)).toEqual([SAY_EMPTY_MESSAGE]);
  });
});

describe("say result", () => {
  it("accepts each say outcome and nothing else", () => {
    expect(sayResultSchema.parse({ ok: true, outcome: "not-bound-session" }).outcome).toBe("not-bound-session");
    expect(sayResultSchema.safeParse({ ok: true, outcome: "spoken" }).success).toBe(false);
  });

  it("gives every outcome its one-line result", () => {
    expect(Object.keys(SAY_RESULT_TEXT).sort()).toEqual([...SAY_OUTCOMES].sort());
    expect(SAY_RESULT_TEXT.sent).toBe("Sent to the voice agent.");
  });

  it("never tells Claude a held or refused reply was spoken", () => {
    // A held reply may still be dropped, so its result promises nothing beyond the wait and says
    // what becomes of it if the call ends first: offered next call after a drop, never heard after any other ending.
    expect(SAY_RESULT_TEXT["held-for-permission"]).toMatch(/^Held: /u);
    expect(SAY_RESULT_TEXT["held-for-permission"]).toContain("If the call drops first, it may be offered on the user's next call");
    expect(SAY_RESULT_TEXT["held-for-permission"]).toContain("if the call ends any other way, nobody hears it");
    expect(SAY_RESULT_TEXT["held-for-permission"]).not.toContain(SAY_RESULT_TEXT.sent);
    for (const refused of ["hold-full", "contains-trigger-phrase"] as const) {
      expect(SAY_RESULT_TEXT[refused]).toMatch(/^Not spoken: /u);
      expect(SAY_RESULT_TEXT[refused]).toContain("nobody heard");
    }
  });

  it("tells Claude how to recover from each refusal", () => {
    expect(SAY_RESULT_TEXT["hold-full"]).toContain("Put your reply in the terminal.");
    expect(SAY_RESULT_TEXT["contains-trigger-phrase"]).toContain("Say the same thing in other words.");
  });

  it("accepts the hold and refusal outcomes as results", () => {
    for (const outcome of ["held-for-permission", "hold-full", "contains-trigger-phrase"] as const) {
      expect(sayResultSchema.parse({ ok: true, outcome }).outcome).toBe(outcome);
    }
  });
});

describe("doctor input", () => {
  it("is a strict object with no fields: both agent surfaces take no arguments", () => {
    expect(doctorInputSchema.parse({})).toEqual({});
  });

  it("rejects any field, so the CLI and the MCP tool cannot grow different options", () => {
    expect(doctorInputSchema.safeParse({ verbose: true }).success).toBe(false);
    expect(doctorInputSchema.safeParse({ port: 7331 }).success).toBe(false);
  });

  it("rejects a non-object", () => {
    expect(doctorInputSchema.safeParse(undefined).success).toBe(false);
    expect(doctorInputSchema.safeParse("doctor").success).toBe(false);
  });
});

// `ready` gets a call ready for the asking session only; see readyInputSchema's comment.
describe("ready input", () => {
  it("takes no arguments", () => {
    expect(readyInputSchema.parse({})).toEqual({});
  });

  it("refuses a session argument, so an agent cannot name another session's call", () => {
    expect(readyInputSchema.safeParse({ sessionId: "other" }).success).toBe(false);
    expect(readyInputSchema.safeParse({ session: "other" }).success).toBe(false);
  });
});

describe("ready request and result", () => {
  it("carries the asking session's id, trimmed, and refuses a blank or oversized one", () => {
    expect(readyRequestSchema.parse({ sessionId: " s-1 " })).toEqual({ sessionId: "s-1" });
    expect(readyRequestSchema.safeParse({ sessionId: " " }).success).toBe(false);
    expect(readyRequestSchema.safeParse({ sessionId: "x".repeat(129) }).success).toBe(false);
  });

  it("has no outcome that starts or places a call", () => {
    const outcomes = readyResultSchema.options.map((option) => option.shape.outcome.value);
    expect(outcomes).toEqual(["ready", "here", "busy", "unknown-session", "unavailable"]);
  });

  it("names the other session for busy and refuses unknown fields", () => {
    expect(readyResultSchema.parse({ outcome: "busy", starting: false, session: { label: "proj" } }))
      .toEqual({ outcome: "busy", starting: false, session: { label: "proj" } });
    expect(readyResultSchema.safeParse({ outcome: "ready", session: { label: "p" }, pageRaised: true, call: "c1" }).success).toBe(false);
  });
});
