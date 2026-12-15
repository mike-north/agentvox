/**
 * The call contract: a page's request to start a voice call, and the single definition of what a
 * usable name for the call's user is.
 *
 * The name belongs to one call, not to the bridge: the companion page reads it from its own URL
 * (`?user=<name>`) and sends it with the call's offer, so two calls on one bridge can address
 * different people. The page (which drops an unusable name) and the bridge (which rejects one at
 * its trust boundary) share these definitions, so the two can never disagree.
 *
 * A name is spoken by the voice model and interpolated into its instructions and into the
 * message Claude receives, so it is display text only: short, printable, and without the
 * characters those texts give structure to. Control and line-separator characters could forge
 * extra lines; the bidirectional controls, the zero-width space and the byte-order mark could make
 * the name read differently from what it holds; and angle brackets, square and curly brackets, the
 * vertical bar, double quotes, backticks and backslashes are what the voice model's control tokens
 * (`<|SpawnThinking|>`), the request envelope's tag and the bridge's quoted phrases are made of.
 * The other format characters stay: the zero-width joiner and non-joiner and the soft hyphen are
 * part of how real names are spelled (a Persian name's non-joiner, an emoji sequence's joiner).
 * Whatever a name says, the bridge never takes it as an instruction.
 */
import { z } from "zod";

/** Longest name accepted, in UTF-16 code units: room for a full name, not for a paragraph. @public */
export const MAX_USER_NAME_CHARS = 40;

/** Name of the companion page's query parameter that carries the call's user name. @public */
export const USER_NAME_PARAM = "user";

/** Control (C0, DEL, C1) and line and paragraph separator characters: they could forge lines. */
const LINE_BREAKING_CHARS = /[\p{Cc}\p{Zl}\p{Zp}]/u;
/**
 * The bidirectional controls (the Arabic letter mark, the left-to-right and right-to-left marks,
 * the embeddings and overrides, the isolates): they reorder how the name reads.
 */
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** The zero-width space and the byte-order mark: they hide a break or a boundary inside the name. */
const INVISIBLE_SPACES = /[\u200b\ufeff]/u;
/** The punctuation that gives structure to the texts a name enters, each as the message names it. */
const STRUCTURAL_PUNCTUATION: Readonly<Record<string, string>> = {
  "<": "an angle bracket",
  ">": "an angle bracket",
  "[": "a square bracket",
  "]": "a square bracket",
  "{": "a curly bracket",
  "}": "a curly bracket",
  "|": "a vertical bar",
  '"': "a double quote",
  "`": "a backtick",
  "\\": "a backslash",
};

/** A character as the message shows it: its code point, since most of these cannot be seen. */
function codePoint(char: string): string {
  return `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
}

/**
 * Why `raw` is not a usable name, in words a person can act on ("contains a bidirectional
 * control (U+202E)"), or null when it is one. Blank counts as unusable here; callers that treat a
 * blank setting as "no name" check for that first.
 *
 * @public
 */
export function userNameProblem(raw: string): string | null {
  const name = raw.trim();
  if (name === "") return "is empty";
  if (name.length > MAX_USER_NAME_CHARS) return `is longer than ${String(MAX_USER_NAME_CHARS)} characters`;
  for (const char of name) {
    if (LINE_BREAKING_CHARS.test(char)) return `contains a control or line-break character (${codePoint(char)})`;
    if (BIDI_CONTROLS.test(char)) return `contains a bidirectional control (${codePoint(char)})`;
    if (INVISIBLE_SPACES.test(char)) {
      return `contains ${char === "\u200b" ? "a zero-width space" : "a byte-order mark"} (${codePoint(char)})`;
    }
    const punctuation = STRUCTURAL_PUNCTUATION[char];
    if (punctuation !== undefined) return `contains ${punctuation} (${char})`;
  }
  return null;
}

/** What a usable name is, said after the problem in every refusal. @public */
export const USER_NAME_RULE = `a name is 1 to ${String(MAX_USER_NAME_CHARS)} characters, without control characters, bidirectional controls, zero-width spaces, brackets, double quotes, backticks, backslashes or a vertical bar`;

/** The refusal for an unusable name: what was found, then the rule. @public */
export function userNameRefusal(raw: string): string {
  return `${userNameProblem(raw) ?? "is not usable"}; ${USER_NAME_RULE}`;
}

/**
 * The usable name in `raw`, trimmed, or null when there is none: absent, blank, longer than
 * {@link MAX_USER_NAME_CHARS} once trimmed, or containing a character a name may not hold (see
 * the module comment). An unusable name is dropped rather than cut or cleaned, since a changed
 * name would be someone else's name.
 *
 * @public
 */
export function parseUserName(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const name = raw.trim();
  return userNameProblem(name) === null ? name : null;
}

/**
 * Schema for a user name arriving over the wire (the session request, the mint request, the
 * phone's sealed offer). Unlike {@link parseUserName} it rejects an unusable name instead of
 * dropping it: the page never sends one, so receiving one means a broken or hostile caller.
 * The output is the trimmed name.
 *
 * @public
 */
export const userNameSchema = z
  .string()
  .transform((raw, ctx) => {
    const name = parseUserName(raw);
    if (name === null) {
      ctx.addIssue({ code: "custom", message: userNameRefusal(raw) });
      return z.NEVER;
    }
    return name;
  });

/**
 * A page asking the bridge to start a voice call: the WebRTC offer and who is calling. Shared by
 * the local page's `POST /api/session` and the phone's sealed mailbox offer, which both end in
 * the same call set-up.
 *
 * @public
 */
export interface VoiceCallRequest {
  /** The page's SDP offer, byte-for-byte (its final CRLF is significant). */
  readonly sdpOffer: string;
  /** Identity of the page making the call, so the bridge can tell which page owns it. */
  readonly clientId: string | null;
  /** What the voice agent and Claude call the user on this call; null when the page gave no name. */
  readonly userName: string | null;
}

/** Runtime schema of a {@link VoiceCallRequest}; an unusable name is rejected, not dropped. @public */
export const voiceCallRequestSchema = z.object({
  sdpOffer: z.string(),
  clientId: z.string().nullable(),
  userName: userNameSchema.nullable(),
});
