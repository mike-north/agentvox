/**
 * Tests for the `say` token estimate: the check that keeps a reply within the voice model's
 * one-append limit, and the contract that estimate must never pass text the model would refuse.
 *
 * The "real" token counts come from the GPT-4o family's tokenizer (o200k_base, via the test-only
 * `js-tiktoken`). The voice model's own tokenizer is not published, so the estimate is checked
 * against the one that can be measured, with a margin in the budget for the difference.
 *
 * Measuring is the slow part: the tokenizer's pair merging is quadratic in the length of a run it
 * cannot split (CJK, hangul, emoji), about half a second or more for 900 such characters. So each
 * case measures its texts under an explicit timeout and keeps every count for later comparisons.
 * Yielding between encodes lets the test runner exchange messages while measurements run.
 *
 * @see https://github.com/openai/tiktoken (o200k_base)
 * @see https://platform.openai.com/docs/guides/realtime (the append's 500-token limit)
 */
import { getEncoding, type Tiktoken } from "js-tiktoken";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  estimateSayTokens,
  SAY_TOKEN_BUDGET,
  SAY_TOKEN_LIMIT,
  SAY_TOKEN_WEIGHTS,
  sayTooManyTokensMessage,
} from "../src/index.js";

/** The measured tokenizer, built on first use, once for the file. */
let o200k: Tiktoken | null = null;
/** What o200k_base counted for each text measured so far, so no text is encoded twice. */
const measured = new Map<string, number>();

/** How many tokens o200k_base counts for `text`. */
function realTokens(text: string): number {
  const known = measured.get(text);
  if (known !== undefined) return known;
  o200k ??= getEncoding("o200k_base");
  const count = o200k.encode(text).length;
  measured.set(text, count);
  return count;
}

/**
 * How long an individual case may spend measuring its texts, including contention with other work.
 */
const MEASURE_TIMEOUT_MS = 60_000;

/** Measures texts once while allowing the runner to handle messages between encodes. */
async function measureAll(texts: Iterable<string>): Promise<void> {
  for (const text of texts) {
    realTokens(text);
    await setImmediate();
  }
}

/** Deterministic pseudo-random source (an LCG), so a failing sample can be reproduced. */
function rng(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** `count` characters, each drawn from `pool` (a string of single code points). */
function sampleFrom(pool: string, count: number, seed: number): string {
  const next = rng(seed);
  const points = Array.from(pool);
  return Array.from({ length: count }, () => points[Math.floor(next() * points.length)] ?? "").join("");
}

/** `count` characters, each a random code point in [lo, hi]. */
function sampleRange(lo: number, hi: number, count: number, seed: number): string {
  const next = rng(seed);
  return Array.from({ length: count }, () => String.fromCodePoint(lo + Math.floor(next() * (hi - lo + 1)))).join("");
}

const ENGLISH =
  "I ran the full test suite and everything passes, so I pushed the branch and opened the pull request. " +
  "One decision is yours: the cache can live in memory, which is simple but forgets on restart, or in a file, which survives a restart but needs cleanup. " +
  "I would pick the file, because losing the cache mid-call would be confusing. ";

/** Ordinary English filled to exactly `length` code points. */
function english(length: number): string {
  return ENGLISH.repeat(Math.ceil(length / ENGLISH.length)).slice(0, length);
}

describe("the budget", () => {
  it("sits below the voice model's 500-token append limit, leaving a margin", () => {
    expect(SAY_TOKEN_LIMIT).toBe(500);
    expect(SAY_TOKEN_BUDGET).toBeLessThan(SAY_TOKEN_LIMIT);
    expect(SAY_TOKEN_BUDGET).toBeGreaterThanOrEqual(SAY_TOKEN_LIMIT * 0.8);
  });
});

describe("the weights", () => {
  // A token is at least one UTF-8 byte, so text never takes more tokens than bytes. A weight of at
  // least 0.9 of the byte length keeps an accepted text within 450 / 0.9 = 500 bytes, the API
  // limit, whatever the tokenizer. Lowering a non-ASCII weight below this gives up that proof.
  it.each([
    ["twoByte", 2],
    ["threeByte", 3],
    ["emoji", 4],
    ["astral", 4],
  ] as const)("keeps the %s weight at 0.9 of its byte length or more", (kind, bytes) => {
    expect(SAY_TOKEN_WEIGHTS[kind]).toBeGreaterThanOrEqual(0.9 * bytes);
  });

  it("makes 450 estimated tokens at most 500 bytes of non-ASCII text, for every script", () => {
    for (const [text, bytes] of [["é", 2], ["漢", 3], ["🙂", 4], ["\u{20000}", 4]] as const) {
      const fits = Math.floor(SAY_TOKEN_BUDGET / (estimateSayTokens(text.repeat(100)) / 100));
      expect(fits * bytes).toBeLessThanOrEqual(SAY_TOKEN_LIMIT);
    }
  });
});

describe("estimateSayTokens: ordinary speech fits", () => {
  it("estimates 900 characters of English well inside the budget", () => {
    expect(english(900)).toHaveLength(900);
    expect(estimateSayTokens(english(900))).toBeLessThanOrEqual(SAY_TOKEN_BUDGET);
  });

  it("estimates one short sentence as a handful of tokens", () => {
    expect(estimateSayTokens("Tests pass.")).toBeLessThanOrEqual(8);
  });
});

describe("estimateSayTokens: against what the tokenizer counts", () => {
  // Each pool is 900 characters of text that tokenizes badly, tried at several lengths.
  const hard: [string, string][] = [
    ["digits", sampleFrom("0123456789", 900, 1)],
    ["random ASCII letters", sampleFrom("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ", 900, 2)],
    ["random letters and spaces", sampleFrom("abcdefghijklmnopqrstuvwxyz      ", 900, 3)],
    ["random printable ASCII", sampleRange(0x20, 0x7e, 900, 4)],
    ["ASCII punctuation", sampleFrom("!@#$%^&*()_+-=[]{};:,.<>/?|~`\"'\\", 900, 5)],
    ["ASCII control characters", sampleRange(0x01, 0x08, 900, 6)],
    ["hex digits", sampleFrom("0123456789abcdef", 900, 7)],
    ["alternating letter and space", "a ".repeat(450)],
    ["URL-like and path-like strings", sampleFrom("abcdef0123456789/-_.:%", 900, 15)],
    ["accented Latin", sampleRange(0xc0, 0xff, 900, 8)],
    ["two-byte letters (Greek, Cyrillic, Arabic)", sampleRange(0x80, 0x7ff, 900, 9)],
    ["hiragana and katakana", sampleRange(0x3040, 0x30ff, 900, 10)],
    ["CJK ideographs", sampleRange(0x4e00, 0x9fff, 900, 11)],
    ["hangul", sampleRange(0xac00, 0xd7a3, 900, 12)],
    ["emoji", sampleRange(0x1f300, 0x1faff, 900, 13)],
    ["repeated emoji", "🙂".repeat(900)],
    ["astral planes", sampleRange(0x10000, 0x10ffff, 900, 14)],
    ["combining marks", "e\u0301".repeat(450)],
  ];
  const lengths = [100, 250, 400, 650, 900];
  /** `text` cut to each of the lengths tried. */
  const cutsOf = (text: string): string[] => lengths.map((length) => Array.from(text).slice(0, length).join(""));
  const englishLengths = [1, 10, 100, 400, 900];

  // The contract: whatever the estimate lets through fits the budget by the real count, so the
  // 10% between budget and limit is left for the voice model's tokenizer being a different one.
  it.each(hard)("lets nothing through that really exceeds the budget: %s", async (_label, text) => {
    await measureAll(cutsOf(text));
    for (const cut of cutsOf(text)) {
      if (estimateSayTokens(cut) <= SAY_TOKEN_BUDGET) {
        expect(realTokens(cut)).toBeLessThanOrEqual(SAY_TOKEN_BUDGET);
      }
    }
  }, MEASURE_TIMEOUT_MS);

  // Kinds priced per character are never estimated below the real count, so a short sample of
  // them is never undercounted either.
  it.each(hard.filter(([label]) => !/letters|printable|URL|alternating|hex/.test(label)))(
    "never estimates %s below the real count",
    (_label, text) => {
      for (const cut of cutsOf(text)) {
        expect(estimateSayTokens(cut)).toBeGreaterThanOrEqual(realTokens(cut));
      }
    },
  );

  it("never estimates English below the real count, at any length up to the character cap", async () => {
    await measureAll(englishLengths.map(english));
    for (const length of englishLengths) {
      expect(estimateSayTokens(english(length))).toBeGreaterThanOrEqual(realTokens(english(length)));
    }
  }, MEASURE_TIMEOUT_MS);
});

describe("estimateSayTokens: what the voice model would refuse is over the budget", () => {
  const refused: [string, string][] = [
    ["900 ASCII punctuation characters", sampleFrom("!@#$%^&*()_+-=[]{};:,.<>/?|~`", 900, 21)],
    ["900 random printable ASCII characters", sampleRange(0x20, 0x7e, 900, 22)],
    ["900 emoji", sampleRange(0x1f300, 0x1faff, 900, 23)],
    ["900 CJK ideographs", sampleRange(0x4e00, 0x9fff, 900, 24)],
    ["900 characters from the astral planes", sampleRange(0x10000, 0x10ffff, 900, 25)],
  ];
  const digits = "7".repeat(900);

  // The voice model refuses an append over 500 tokens. Any text the tokenizer counts above the
  // limit must also be estimated above the budget, or `say` would pass text that is then dropped.
  it.each(refused)("%s", async (_label, text) => {
    await measureAll([text]);
    expect(realTokens(text)).toBeGreaterThan(SAY_TOKEN_LIMIT);
    expect(estimateSayTokens(text)).toBeGreaterThan(SAY_TOKEN_BUDGET);
  }, MEASURE_TIMEOUT_MS);

  // About 700 tokens were measured for 900 digits at the voice model; o200k_base counts 300. The
  // estimate keeps the pessimistic reading, since the voice model's tokenizer is not the one
  // measured here.
  it("treats 900 digits as over the budget although o200k_base counts only 300", async () => {
    await measureAll([digits]);
    expect(realTokens(digits)).toBeLessThan(SAY_TOKEN_LIMIT);
    expect(estimateSayTokens(digits)).toBeGreaterThan(SAY_TOKEN_BUDGET);
  }, MEASURE_TIMEOUT_MS);
});

describe("estimateSayTokens: arithmetic of the estimate", () => {
  it("counts every other ASCII character as one token", () => {
    expect(estimateSayTokens("!".repeat(100))).toBe(100);
    expect(estimateSayTokens("!".repeat(SAY_TOKEN_BUDGET))).toBe(SAY_TOKEN_BUDGET);
    expect(estimateSayTokens("!".repeat(SAY_TOKEN_BUDGET + 1))).toBe(SAY_TOKEN_BUDGET + 1);
  });

  it("counts a longer text at least as high as any prefix of it", () => {
    const text = english(900);
    let previous = 0;
    for (let end = 50; end <= 900; end += 50) {
      const estimate = estimateSayTokens(text.slice(0, end));
      expect(estimate).toBeGreaterThanOrEqual(previous);
      previous = estimate;
    }
  });

  it("is zero for no text", () => {
    expect(estimateSayTokens("")).toBe(0);
  });
});

describe("sayTooManyTokensMessage", () => {
  it("tells the agent to shorten the reply or keep the detail in the terminal, naming `say`", () => {
    const message = sayTooManyTokensMessage(612);
    expect(message).toBe(
      `say text is too long for the voice agent to take in one reply (about 612 tokens; the limit is ${String(SAY_TOKEN_BUDGET)}); shorten it, or keep the detail in the terminal`,
    );
  });

  it("names no particular coding agent, since the contract is shared", () => {
    expect(sayTooManyTokensMessage(612).toLowerCase()).not.toContain("claude");
  });

  it("carries no quote or backslash, so `vox say` can lift it from the bridge's JSON answer", () => {
    expect(sayTooManyTokensMessage(612)).not.toMatch(/["\\]/);
  });
});
