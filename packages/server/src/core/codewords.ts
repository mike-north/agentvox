/**
 * Speakable codewords for permission verdicts. A pending permission request gets one fresh
 * codeword; the voice model must say "Approving <codeword>" or "Denying <codeword>" so the
 * router can tell a verdict for *this* request from stray speech or a stale earlier verdict.
 * Words are short, common, phonetically distinct, and unlikely to appear in normal conversation
 * about code.
 */
import { randomInt } from "node:crypto";

export const CODEWORDS: readonly string[] = [
  "maple",
  "falcon",
  "harbor",
  "copper",
  "violet",
  "summit",
  "lantern",
  "meadow",
  "orbit",
  "pepper",
  "saffron",
  "tundra",
  "walnut",
  "zephyr",
  "amber",
  "cobalt",
  "dune",
  "ember",
  "fjord",
  "glacier",
  "indigo",
  "juniper",
  "kestrel",
  "lotus",
];

/** Picks a codeword different from `avoid` (the previous request's word) when possible. */
export function pickCodeword(avoid: string | null = null): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const word = CODEWORDS[randomInt(CODEWORDS.length)] ?? "maple";
    if (word !== avoid) return word;
  }
  return CODEWORDS[0] ?? "maple";
}
