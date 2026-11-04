/**
 * `say` texts shared by the three suites that pin the same refusal on three surfaces (the HTTP
 * route, the MCP tool and the `vox say` script), so each surface is fed the identical text and
 * the suites cannot drift into testing different cases.
 *
 * Test fixtures only: the expected outcomes are written in each suite from the `say` contract, not
 * derived here.
 */
import { estimateSayTokens, SAY_MAX_CHARS, SAY_TOKEN_BUDGET } from "@agtvox/contracts";

const SENTENCES =
  "I ran the full test suite and everything passes, so I pushed the branch and opened the pull request. " +
  "One decision is yours: the cache can live in memory, which is simple but forgets on restart, or in a file, which survives a restart but needs cleanup. ";

/** Ordinary English, ending in a word, with exactly `length` code points. */
export function englishOfLength(length: number): string {
  return SENTENCES.repeat(Math.ceil(length / SENTENCES.length))
    .slice(0, length)
    .trimEnd()
    .padEnd(length, "x");
}

/** Exactly the longest reply the character cap allows, in ordinary English. Fits the voice model. */
export const ENGLISH_AT_CAP = englishOfLength(SAY_MAX_CHARS);

/** 900 characters of punctuation: within the character cap, far over the voice model's append limit. */
export const PUNCTUATION_AT_CAP = "!?;:,.-_=+*/#@%&".repeat(60).slice(0, SAY_MAX_CHARS);

/** 900 digits: within the character cap, over the budget the estimate allows. */
export const DIGITS_AT_CAP = "4".repeat(SAY_MAX_CHARS);

/** English followed by punctuation, with an estimate of exactly the token budget. */
export const MIXED_AT_BUDGET = (() => {
  const prefix = englishOfLength(300);
  return `${prefix}${"!".repeat(SAY_TOKEN_BUDGET - estimateSayTokens(prefix))}`;
})();

/** The mixed text one punctuation mark longer: one estimated token over the budget. */
export const MIXED_ONE_OVER_BUDGET = `${MIXED_AT_BUDGET}!`;
