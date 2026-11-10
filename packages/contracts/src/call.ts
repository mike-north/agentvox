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
 * extra lines; format characters (bidirectional overrides, zero-width marks) could make the name
 * read differently from what it holds; and angle brackets, square and curly brackets, the vertical
 * bar, double quotes, backticks and backslashes are what the voice model's control tokens
 * (`<|SpawnThinking|>`), the request envelope's tag and the bridge's quoted phrases are made of.
 * Whatever a name says, the bridge never takes it as an instruction.
 */
import { z } from "zod";

/** Longest name accepted, in UTF-16 code units: room for a full name, not for a paragraph. */
export const MAX_USER_NAME_CHARS = 40;

/** Name of the companion page's query parameter that carries the call's user name. */
export const USER_NAME_PARAM = "user";

/**
 * Characters a name may not contain: control (C0, DEL, C1), format, and line and paragraph
 * separator characters, and the punctuation that gives structure to the texts a name enters.
 */
const UNUSABLE_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>[\]{}|"`\\]/u;

/**
 * The usable name in `raw`, trimmed, or null when there is none: absent, blank, longer than
 * {@link MAX_USER_NAME_CHARS} once trimmed, or containing a character a name may not hold (see
 * the module comment). An unusable name is dropped rather than cut or cleaned, since a changed
 * name would be someone else's name.
 */
export function parseUserName(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const name = raw.trim();
  if (name === "" || name.length > MAX_USER_NAME_CHARS || UNUSABLE_CHARS.test(name)) return null;
  return name;
}

/**
 * Schema for a user name arriving over the wire (the session request, the mint request, the
 * phone's sealed offer). Unlike {@link parseUserName} it rejects an unusable name instead of
 * dropping it: the page never sends one, so receiving one means a broken or hostile caller.
 * The output is the trimmed name.
 */
export const userNameSchema = z
  .string()
  .transform((raw, ctx) => {
    const name = parseUserName(raw);
    if (name === null) {
      ctx.addIssue({
        code: "custom",
        message: `must be 1 to ${String(MAX_USER_NAME_CHARS)} printable characters, without brackets, quotes, backticks, backslashes or a vertical bar`,
      });
      return z.NEVER;
    }
    return name;
  });

/**
 * A page asking the bridge to start a voice call: the WebRTC offer and who is calling. Shared by
 * the local page's `POST /api/session` and the phone's sealed mailbox offer, which both end in
 * the same call set-up.
 */
export interface VoiceCallRequest {
  /** The page's SDP offer, byte-for-byte (its final CRLF is significant). */
  readonly sdpOffer: string;
  /** Identity of the page making the call, so the bridge can tell which page owns it. */
  readonly clientId: string | null;
  /** What the voice agent and Claude call the user on this call; null when the page gave no name. */
  readonly userName: string | null;
}

/** Runtime schema of a {@link VoiceCallRequest}; an unusable name is rejected, not dropped. */
export const voiceCallRequestSchema = z.object({
  sdpOffer: z.string(),
  clientId: z.string().nullable(),
  userName: userNameSchema.nullable(),
});
