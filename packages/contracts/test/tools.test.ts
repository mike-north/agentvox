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
  SAY_EMPTY_MESSAGE,
  SAY_MAX_CHARS,
  SAY_OUTCOMES,
  SAY_RESULT_TEXT,
  sayInputSchema,
  sayResultSchema,
  sayTooLongMessage,
} from "../src/index.js";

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
    expect(sayInputSchema.safeParse({ text: "a".repeat(901) }).success).toBe(false);
    expect(sayInputSchema.safeParse({ text: "a".repeat(900) }).success).toBe(true);
  });

  it("counts the limit in code points, so 900 emoji fit and the refusal names the code-point length", () => {
    expect(sayInputSchema.safeParse({ text: "🙂".repeat(900) }).success).toBe(true);
    const result = sayInputSchema.safeParse({ text: "🙂".repeat(901) });
    expect(result.error?.issues[0]?.message).toBe("say text is 901 characters; the limit is 900");
    expect(sayTooLongMessage(901)).toBe("say text is 901 characters; the limit is 900");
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
