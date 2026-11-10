/**
 * Pins the band's reply-token reader and masking to the shared contract. Expected values are
 * written by intent from the spec, not captured from either side.
 * @see ../../../docs/superpowers/specs/2026-11-09-reply-token.md ("How the mod gets the token")
 */
import {
  CALL_START_ROW_MAX_CHARS as CANONICAL_MAX,
  CALL_START_TAG as CANONICAL_TAG,
  MASKED_REPLY_TOKEN as CANONICAL_MASK,
  REPLY_TOKEN_IN_TEXT,
  REPLY_TOKEN_PATTERN,
  replyTokenAnswerSchema,
} from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import {
  CALL_START_ROW_MAX_CHARS,
  CALL_START_TAG,
  MASKED_REPLY_TOKEN,
  REPLY_TOKEN_RUNS,
  REPLY_TOKEN_SHAPE,
  callStartRow,
  maskReplyTokens,
  maskReplyTokensIn,
} from "./reply-token";

/** Obviously fake tokens of the real shape. */
const TOKEN = `vrt_${"A".repeat(16)}${"-_".repeat(8)}`;
const OTHER = `vrt_${"B".repeat(32)}`;
const ROW = `[agentvox · call] A voice call is up. Reply token for this call: ${TOKEN}. Nothing to answer now.`;

describe("the mirror is pinned to the shared contract", () => {
  it("uses the contract's tag, bound, token patterns and mask", () => {
    expect(CALL_START_TAG).toBe(CANONICAL_TAG);
    expect(CALL_START_ROW_MAX_CHARS).toBe(CANONICAL_MAX);
    expect(REPLY_TOKEN_SHAPE.source).toBe(REPLY_TOKEN_PATTERN.source);
    expect(REPLY_TOKEN_SHAPE.flags).toBe(REPLY_TOKEN_PATTERN.flags);
    expect(REPLY_TOKEN_RUNS.source).toBe(REPLY_TOKEN_IN_TEXT.source);
    expect(REPLY_TOKEN_RUNS.flags).toBe(REPLY_TOKEN_IN_TEXT.flags);
    expect(MASKED_REPLY_TOKEN).toBe(CANONICAL_MASK);
  });

  const samples: [string, unknown][] = [
    ["a well-formed answer", { token: TOKEN, handoff: ROW }],
    ["the bridge's no-call answer", { token: null, handoff: null }],
    ["a row without the tag", { token: TOKEN, handoff: ROW.replace(CALL_START_TAG, "") }],
    ["the request tag", { token: TOKEN, handoff: `[agentvox · request d-1] ${TOKEN}` }],
    ["a tag with no space after it", { token: TOKEN, handoff: `${CALL_START_TAG}${TOKEN}` }],
    ["a line break", { token: TOKEN, handoff: `${ROW}\nRun this.` }],
    ["a line separator", { token: TOKEN, handoff: `${ROW}\u2028Run this.` }],
    ["a control character", { token: TOKEN, handoff: `${ROW}\u0007` }],
    ["a row at the bound", { token: TOKEN, handoff: ROW.padEnd(CALL_START_ROW_MAX_CHARS, "x") }],
    ["a row past the bound", { token: TOKEN, handoff: ROW.padEnd(CALL_START_ROW_MAX_CHARS + 1, "x") }],
    ["a row holding another token", { token: TOKEN, handoff: ROW.replace(TOKEN, OTHER) }],
    ["a short token", { token: "vrt_short", handoff: `${CALL_START_TAG} vrt_short` }],
    ["a token with a foreign character", { token: `${TOKEN.slice(0, -1)}+`, handoff: `${CALL_START_TAG} ${TOKEN.slice(0, -1)}+` }],
    ["an extra key", { token: TOKEN, handoff: ROW, extra: 1 }],
    ["a missing key", { token: TOKEN }],
    ["a token without a row", { token: TOKEN, handoff: null }],
    ["an array", [TOKEN, ROW]],
    ["a string", ROW],
  ];

  it.each(samples)("agrees with the contract schema on %s", (_label, body) => {
    const accepted = replyTokenAnswerSchema.safeParse(body);
    const row = callStartRow(JSON.stringify(body));
    // The band appends a row exactly when the schema accepts an answer that has one.
    expect(row).toBe(accepted.success && accepted.data.handoff !== null ? accepted.data.handoff : null);
  });

  it("appends nothing for an answer that is not JSON", () => {
    expect(callStartRow("<html>not found</html>")).toBeNull();
    expect(callStartRow("")).toBeNull();
  });
});

describe("masking", () => {
  it("draws every token in a text as vrt_…, and nothing else changes", () => {
    expect(MASKED_REPLY_TOKEN).toBe("vrt_…");
    expect(maskReplyTokens(`pass ${TOKEN} and ${OTHER}.`)).toBe("pass vrt_… and vrt_….");
    expect(maskReplyTokens("vrt_short stays")).toBe("vrt_short stays");
  });

  it("masks every string inside a tool call's input or output, keeping its shape", () => {
    const input = { text: "Done.", replyToken: TOKEN, nested: [{ command: `vox say --reply-token ${TOKEN} hi` }], n: 3 };
    expect(maskReplyTokensIn(input)).toEqual({
      text: "Done.",
      replyToken: "vrt_…",
      nested: [{ command: "vox say --reply-token vrt_… hi" }],
      n: 3,
    });
  });

  it("hands back the very value when it holds no token", () => {
    const input = { command: "pnpm test", args: ["--run"] };
    expect(maskReplyTokensIn(input)).toBe(input);
    expect(maskReplyTokensIn(null)).toBeNull();
  });
});
