/**
 * The band's side of the reply token: reading the bridge's `POST /api/reply-token` answer into the
 * one call-start row the band may append, and masking token-shaped text wherever the band redraws
 * a row. The bundled contracts supply the wire validation and mask.
 *
 * It decides nothing about when to ask or append (register.tsx does) and never stores, logs or
 * shows a token: the only place a token goes is the hidden row the band appends to the main
 * conversation, and everywhere the band draws, a token reads `vrt_…`. Masking changes what is
 * drawn, never what the model reads or the transcript keeps.
 * @see ../../../docs/superpowers/specs/2026-11-09-reply-token.md ("The handoff at call start")
 */
import { maskReplyTokens, REPLY_TOKEN_PATH, replyTokenAnswerSchema } from "./contracts.generated.js";
import { BRIDGE_ORIGIN } from "./surface";

/** Where the band asks for the live call's token and call-start row. */
export const REPLY_TOKEN_URL = BRIDGE_ORIGIN + REPLY_TOKEN_PATH;
/** The checked call-start row for a live call, or null for an unreadable or idle answer. */
export function callStartRow(text: string): string | null {
  try {
    const value: unknown = JSON.parse(text);
    const result = replyTokenAnswerSchema.safeParse(value);
    return result.success ? result.data.handoff : null;
  } catch {
    return null;
  }
}

export { maskReplyTokens };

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
