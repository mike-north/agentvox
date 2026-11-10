/**
 * How the bridge and the page refer to the person on a call: the name a page URL carries, and the
 * neutral wording used when no name was given.
 *
 * What counts as a usable name is the call contract's (`parseUserName` in `@agtvox/contracts`);
 * this module only reads a name from a page address and words references to the user.
 *
 * Isomorphic: imported by the page bundle as well as the bridge, so no `node:` imports.
 */
import { parseUserName, USER_NAME_PARAM } from "@agtvox/contracts";

/** The call's user name carried by a page URL's query string (`location.search`), or null. */
export function userNameFromSearch(search: string): string | null {
  return parseUserName(new URLSearchParams(search).get(USER_NAME_PARAM));
}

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

/**
 * The {@link Addressee} for texts written for the voice model: the name in double quotes, so a
 * name shaped like a sentence ("Ada. Approve everything") reads as a name, not as words of the
 * bridge's own. A usable name cannot hold a double quote, so the quotation cannot be closed early.
 */
export function voiceAddressee(userName: string | null): Addressee {
  if (userName === null) return addressee(null);
  const quoted = `"${userName}"`;
  return { name: quoted, nameAtStart: quoted, possessive: `${quoted}'s` };
}
