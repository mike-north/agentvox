/**
 * The band's side of the reply token: reading the bridge's `POST /api/reply-token` answer into the
 * one call-start row the band may append, and masking token-shaped text wherever the band redraws
 * a row. A sandbox-safe, dependency-free mirror of `@agtvox/contracts` (`reply-token.ts`), pinned
 * to it by reply-token.spec.ts.
 *
 * It decides nothing about when to ask or append (register.tsx does) and never stores, logs or
 * shows a token: the only place a token goes is the hidden row the band appends to the main
 * conversation, and everywhere the band draws, a token reads `vrt_…`. Masking changes what is
 * drawn, never what the model reads or the transcript keeps.
 * @see ../../../docs/superpowers/specs/2026-11-09-reply-token.md ("The handoff at call start")
 */
import { BRIDGE_ORIGIN } from "./surface";

/** Where the band asks for the live call's token and call-start row. */
export const REPLY_TOKEN_URL = `${BRIDGE_ORIGIN}/api/reply-token`;
/** Exactly one reply token: `vrt_` and 32 base64url characters. */
export const REPLY_TOKEN_SHAPE = /^vrt_[A-Za-z0-9_-]{32}$/u;
/** Every token-shaped run in a text; global, so only for `replace`. */
export const REPLY_TOKEN_RUNS = /vrt_[A-Za-z0-9_-]{32}/gu;
/** What a token reads as wherever the band draws it. */
export const MASKED_REPLY_TOKEN = "vrt_…";
/** The tag that opens the call-start row (never the request tag). */
export const CALL_START_TAG = "[agentvox · call]";
/** The longest call-start row the band appends. */
export const CALL_START_ROW_MAX_CHARS = 1000;

/** A line break or control character: the row must be one line. */
const NOT_ONE_LINE = /[\p{Cc}\u2028\u2029]/u;

/**
 * The call-start row to append, from the route's answer text: present only when the answer names a
 * well-formed token and a row that opens with {@link CALL_START_TAG}, is one line of at most
 * {@link CALL_START_ROW_MAX_CHARS} and holds that token. Null for the bridge's "no call" answer
 * and for anything malformed, which the band ignores.
 */
export function callStartRow(text: string): string | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body).sort();
  if (keys.length !== 2 || keys[0] !== "handoff" || keys[1] !== "token") return null;
  const { token, handoff } = body as { token: unknown; handoff: unknown };
  if (typeof token !== "string" || typeof handoff !== "string") return null;
  if (!REPLY_TOKEN_SHAPE.test(token)) return null;
  if (handoff.length > CALL_START_ROW_MAX_CHARS || !handoff.startsWith(`${CALL_START_TAG} `)) return null;
  if (NOT_ONE_LINE.test(handoff) || !handoff.includes(token)) return null;
  return handoff;
}

/** `text` with every token-shaped run drawn as {@link MASKED_REPLY_TOKEN}. */
export function maskReplyTokens(text: string): string {
  return text.replace(REPLY_TOKEN_RUNS, MASKED_REPLY_TOKEN);
}

/**
 * `value` (a tool call's input or output) with every string in it masked, keeping its shape. The
 * same value comes back, by reference, when nothing in it held a token, so a caller can pass the
 * engine's own props through untouched.
 */
export function maskReplyTokensIn(value: unknown): unknown {
  if (typeof value === "string") return maskReplyTokens(value);
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    const masked = items.map(maskReplyTokensIn);
    return masked.some((item, i) => item !== items[i]) ? masked : value;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value);
    const masked = entries.map(([k, v]) => [k, maskReplyTokensIn(v)] as const);
    return masked.some(([, v], i) => v !== entries[i]?.[1]) ? Object.fromEntries(masked) : value;
  }
  return value;
}
