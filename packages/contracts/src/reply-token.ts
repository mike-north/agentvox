/**
 * The reply token's shape, defined once for the bridge that mints it, the clients that carry it,
 * the plugin and the bridge that mask it and the event log that redacts it. A reply token is the
 * live call's proof that a `say` came through the bound session's main-agent context: the bridge
 * mints one per call and hands it to that context only. It is a bearer value for one call, never
 * spoken, never in surface state, notices, the page, the event log or any text sent to the voice
 * model, and separate from the request id.
 *
 * This module knows what a token looks like and how the mod asks for one; it does not mint, check
 * or retire tokens (the bridge's `reply-token.ts` does).
 * @see ../../../docs/superpowers/specs/2026-11-09-reply-token.md
 */
import { z } from "zod";
import { envelopeTag } from "./claude-envelope.js";

/** Every reply token starts with this, so masking and redaction can find one anywhere in text. @public */
export const REPLY_TOKEN_PREFIX = "vrt_";

/** Random bytes behind a token: 192 bits, which base64url spells in exactly 32 characters. @public */
export const REPLY_TOKEN_BYTES = 24;

/** Characters after the prefix: the base64url spelling of {@link REPLY_TOKEN_BYTES} bytes. @public */
export const REPLY_TOKEN_BODY_CHARS = Math.ceil((REPLY_TOKEN_BYTES * 8) / 6);

// The base64url alphabet used by the bridge's encoder. Keep the source in the
// intersection of ECMAScript regex and POSIX ERE so Bash can run the same grammar.
const body = "[A-Za-z0-9_-]";
const prefix = REPLY_TOKEN_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const fullBody = `${body}{${String(REPLY_TOKEN_BODY_CHARS)}}`;
const tokenSource = prefix + fullBody;
/** A token or visible fragment in scratch-session diagnostics, where wrapping can cut a token anywhere. @public */
export const REPLY_TOKEN_FRAGMENT_IN_TEXT = new RegExp(`${prefix}${body}+`, "gu");

const tokenInText = new RegExp(tokenSource, "u");

/** Exactly one reply token and nothing else. @public */
export const REPLY_TOKEN_PATTERN = new RegExp(`^${tokenSource}$`, "u");

/**
 * A token-shaped run inside longer text, for finding (and masking or refusing) every token a text
 * holds. Global, so callers use it with `replace` or `matchAll`, never with `test` (which keeps
 * state between calls).
 *
 * @public
 */
export const REPLY_TOKEN_IN_TEXT = new RegExp(tokenSource, "gu");

/**
 * What a token reads as wherever it is shown or passed on but must not travel whole: the plugin's
 * drawn rows, and every text the bridge sends the voice model.
 *
 * @public
 */
export const MASKED_REPLY_TOKEN = `${REPLY_TOKEN_PREFIX}…`;

/**
 * Whole tokens and ellipsis-truncated tokens, including when a URL encoder
 * escaped underscores in the prefix. The bridge masks text before truncating it.
 */
const tracePrefix = prefix.replaceAll("_", "(?:_|%5[Ff])");
const truncatedBody = REPLY_TOKEN_BODY_CHARS > 1
  ? `|${body}{1,${String(REPLY_TOKEN_BODY_CHARS - 1)}}…`
  : "";
const REPLY_TOKEN_TRACES = new RegExp(`${tracePrefix}(?:${fullBody}${truncatedBody})`, "gu");

/** `text` with every trace of a token (see `REPLY_TOKEN_TRACES`) replaced by {@link MASKED_REPLY_TOKEN}. @public */
export function maskReplyTokens(text: string): string {
  return text.replace(REPLY_TOKEN_TRACES, () => MASKED_REPLY_TOKEN);
}

/** Whether `text` holds anything shaped like a reply token. @public */
export function containsReplyToken(text: string): boolean {
  return tokenInText.test(text);
}

/** Why say text holding a token-shaped string is refused, on every surface (it must never be spoken). @public */
export const SAY_HOLDS_REPLY_TOKEN_MESSAGE = "say text must not contain the reply token";

/**
 * The tag that opens the call-start row, the hidden row that hands a call's token to the bound
 * session's main conversation. It is never the request tag (`[agentvox · request <id>]`), so the
 * row is never read as a spoken request.
 *
 * @public
 */
export const CALL_START_TAG = envelopeTag("call");

/**
 * The longest call-start row the plugin appends. The bridge's row is about 330 characters; the
 * bound keeps a misbehaving bridge from putting a page of text into the conversation.
 *
 * @public
 */
export const CALL_START_ROW_MAX_CHARS = 1000;

/**
 * The bridge's answer to `POST /api/reply-token`: the live call's token and the hidden call-start
 * row the plugin appends to the bound session's main conversation, or both null when the caller is
 * not the bound session or no call is live. The row's wording is the bridge's, like the envelope's;
 * its form is checked here: one bounded line, opening with {@link CALL_START_TAG}, that holds the
 * token it comes with.
 *
 * @public
 */
export const replyTokenAnswerSchema = z.union([
  z
    .strictObject({
      token: z.string().regex(REPLY_TOKEN_PATTERN),
      handoff: z
        .string()
        .max(CALL_START_ROW_MAX_CHARS)
        .refine((row) => row.startsWith(`${CALL_START_TAG} `), "the call-start row opens with its tag")
        .refine((row) => !/[\p{Cc}\u2028\u2029]/u.test(row), "the call-start row is one line"),
    })
    .refine((answer) => answer.handoff.includes(answer.token), "the call-start row holds its token"),
  z.strictObject({ token: z.null(), handoff: z.null() }),
]);
/** The bridge's answer to `POST /api/reply-token`, as {@link replyTokenAnswerSchema} parses it: a token with its call-start row, or both null. @public */
export type ReplyTokenAnswer = z.infer<typeof replyTokenAnswerSchema>;
