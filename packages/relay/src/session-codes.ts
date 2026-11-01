/**
 * Session codes: the only credential a page needs to reach a bridge through the relay.
 * Generated on the laptop, typed on the phone. Short enough to read aloud, random enough
 * (40 bits) that guessing one before it expires is impractical given the relay's rate of
 * one lookup per request. The alphabet omits `0 O 1 I L` so spoken codes are unambiguous.
 */
import { randomInt } from "node:crypto";
import { SESSION_CODE_ALPHABET, SESSION_CODE_LENGTH } from "./protocol.js";

export function generateSessionCode(): string {
  let out = "";
  for (let i = 0; i < SESSION_CODE_LENGTH; i++) {
    out += SESSION_CODE_ALPHABET.charAt(randomInt(SESSION_CODE_ALPHABET.length));
  }
  return out;
}

/**
 * Canonical form of user input: upper-case with whitespace and dashes removed.
 * Returns null when the result is not a well-formed code.
 */
export function normalizeSessionCode(input: string): string | null {
  const cleaned = input.toUpperCase().replace(/[\s-]+/g, "");
  if (cleaned.length !== SESSION_CODE_LENGTH) return null;
  for (const ch of cleaned) if (!SESSION_CODE_ALPHABET.includes(ch)) return null;
  return cleaned;
}

/** Display form for printing and reading aloud: `ABCD-EFGH`. */
export function formatSessionCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}
