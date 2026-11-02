/**
 * The name the voice agent and Claude use for the person on a call, and the neutral wording used
 * when no name was given.
 *
 * The name belongs to one call, not to the bridge: the companion page reads it from its own URL
 * (`?user=<name>`) and sends it with the call's offer, so two calls on one bridge can address
 * different people. This module is the single definition of what a usable name is, shared by the
 * page (which drops an unusable one) and the bridge (which rejects one at its trust boundary), so
 * the two can never disagree.
 *
 * A name is spoken by the voice model and interpolated into its instructions and into the
 * message Claude receives, so only short, printable text is accepted: control characters could
 * forge extra lines in those texts or in a log line.
 *
 * Isomorphic: imported by the page bundle as well as the bridge, so no `node:` imports.
 */
import { z } from "zod";

/** Longest name accepted, in UTF-16 code units: room for a full name, not for a paragraph. */
export const MAX_USER_NAME_CHARS = 40;

/** Name of the companion page's query parameter that carries the call's user name. */
export const USER_NAME_PARAM = "user";

/** Control characters (C0, DEL, C1) and the Unicode line and paragraph separators. */
const CONTROL_CHARS = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/**
 * The usable name in `raw`, trimmed, or null when there is none: absent, blank, longer than
 * {@link MAX_USER_NAME_CHARS} once trimmed, or containing a control character. A name that is too
 * long is dropped rather than cut, since a truncated name would be someone else's name.
 */
export function parseUserName(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const name = raw.trim();
  if (name === "" || name.length > MAX_USER_NAME_CHARS || CONTROL_CHARS.test(name)) return null;
  return name;
}

/** The call's user name carried by a page URL's query string (`location.search`), or null. */
export function userNameFromSearch(search: string): string | null {
  return parseUserName(new URLSearchParams(search).get(USER_NAME_PARAM));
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
        message: `must be 1 to ${String(MAX_USER_NAME_CHARS)} printable characters`,
      });
      return z.NEVER;
    }
    return name;
  });

/**
 * How texts written for the voice model or Claude refer to the call's user: by name when the
 * page gave one, otherwise as "the user". Never a gendered pronoun, since nothing says who the
 * user is.
 */
export interface Addressee {
  /** Mid-sentence reference: "Ada" or "the user". */
  readonly name: string;
  /** Sentence-initial reference: "Ada" or "The user". */
  readonly nameAtStart: string;
  /** Mid-sentence possessive: "Ada's" or "the user's". */
  readonly possessive: string;
}

/** The {@link Addressee} for a call whose user name is `userName` (null: no name given). */
export function addressee(userName: string | null): Addressee {
  if (userName === null) return { name: "the user", nameAtStart: "The user", possessive: "the user's" };
  return { name: userName, nameAtStart: userName, possessive: `${userName}'s` };
}
