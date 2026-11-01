/**
 * Session code generation and normalization.
 * @see ../src/protocol.ts for the alphabet and length the relay accepts.
 */
import { describe, expect, it } from "vitest";
import { SESSION_CODE_ALPHABET, SESSION_CODE_LENGTH } from "../src/protocol.js";
import { formatSessionCode, generateSessionCode, normalizeSessionCode } from "../src/session-codes.js";

describe("generateSessionCode", () => {
  it("produces codes of the documented length drawn only from the alphabet", () => {
    for (let i = 0; i < 50; i++) {
      const code = generateSessionCode();
      expect(code).toHaveLength(SESSION_CODE_LENGTH);
      for (const ch of code) expect(SESSION_CODE_ALPHABET).toContain(ch);
    }
  });

  it("does not repeat across a small sample", () => {
    const seen = new Set(Array.from({ length: 200 }, () => generateSessionCode()));
    expect(seen.size).toBe(200);
  });
});

describe("normalizeSessionCode", () => {
  it("upper-cases and strips dashes and whitespace", () => {
    expect(normalizeSessionCode(" abcd-efgh ")).toBe("ABCDEFGH");
  });

  it("rejects wrong lengths", () => {
    expect(normalizeSessionCode("ABCDEFG")).toBeNull();
    expect(normalizeSessionCode("ABCDEFGHJ")).toBeNull();
    expect(normalizeSessionCode("")).toBeNull();
  });

  it("rejects glyphs outside the alphabet (0, O, 1, I)", () => {
    expect(normalizeSessionCode("ABCDEFG0")).toBeNull();
    expect(normalizeSessionCode("ABCDEFGO")).toBeNull();
    expect(normalizeSessionCode("ABCDEFG1")).toBeNull();
    expect(normalizeSessionCode("ABCDEFGI")).toBeNull();
  });

  it("round-trips generated codes through the display format", () => {
    const code = generateSessionCode();
    expect(formatSessionCode(code)).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(normalizeSessionCode(formatSessionCode(code))).toBe(code);
  });
});
