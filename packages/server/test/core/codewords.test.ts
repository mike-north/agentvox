/**
 * The permission codeword space must be too large to list in one `say`: text that merely has to
 * be read out must not be able to carry the right approval phrase by naming every candidate.
 * The bound is `say`'s character limit, from the `say` contract.
 */
import { describe, expect, it } from "vitest";
import { SAY_MAX_CHARS } from "@agtvox/contracts";
import { CODEWORD_ADJECTIVES, CODEWORD_NOUNS, CODEWORD_SPACE_SIZE, pickCodeword } from "../../src/core/codewords.js";
import { approvalPhrase } from "../../src/openai/trigger-phrases.js";
import { detectTrigger } from "../../src/core/triggers.js";

describe("permission codewords", () => {
  it("draws from a space of 64 × 64 two-word codewords", () => {
    expect(CODEWORD_ADJECTIVES).toHaveLength(64);
    expect(CODEWORD_NOUNS).toHaveLength(64);
    expect(CODEWORD_SPACE_SIZE).toBe(4096);
  });

  it("uses distinct, lower-case, letters-only words", () => {
    const all = [...CODEWORD_ADJECTIVES, ...CODEWORD_NOUNS];
    expect(new Set(all).size).toBe(all.length);
    for (const word of all) expect(word).toMatch(/^[a-z]{4,9}$/u);
  });

  it("lets one say list under 1% of the approval phrases", () => {
    // The shortest phrases, packed as tightly as text can be: "Approving <a> <n>." each.
    const lengths = CODEWORD_ADJECTIVES.flatMap((a) => CODEWORD_NOUNS.map((n) => `${approvalPhrase(`${a} ${n}`)}. `.length)).sort(
      (x, y) => x - y,
    );
    let used = 0;
    let listed = 0;
    for (const length of lengths) {
      if (used + length > SAY_MAX_CHARS) break;
      used += length;
      listed += 1;
    }
    expect(listed / CODEWORD_SPACE_SIZE).toBeLessThan(0.01);
  });

  it("picks a two-word codeword the trigger matcher recognises", () => {
    const codeword = pickCodeword();
    const [adjective, noun, ...rest] = codeword.split(" ");
    expect(rest).toEqual([]);
    expect(CODEWORD_ADJECTIVES).toContain(adjective);
    expect(CODEWORD_NOUNS).toContain(noun);
    expect(detectTrigger(`${approvalPhrase(codeword)}.`, { codeword })).toEqual({ kind: "approve" });
    expect(detectTrigger(`Approving ${String(adjective)}.`, { codeword })).toBeNull();
  });

  it("never repeats a codeword already used in the call", () => {
    // Regression: only the previous codeword was avoided, so one call could offer a codeword twice.
    const all = CODEWORD_ADJECTIVES.flatMap((a) => CODEWORD_NOUNS.map((n) => `${a} ${n}`));
    const left = all[1234] ?? "";
    const used = new Set(all.filter((c) => c !== left));
    expect(pickCodeword(used)).toBe(left);
  });

  it("still picks one when a call has used the whole space", () => {
    const all = new Set(CODEWORD_ADJECTIVES.flatMap((a) => CODEWORD_NOUNS.map((n) => `${a} ${n}`)));
    expect(all.has(pickCodeword(all))).toBe(true);
  });
});
