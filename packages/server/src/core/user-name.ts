/**
 * How the bridge and the page refer to the person on a call: the name a page URL carries, how texts
 * a model reads refer to them (the name without invisible characters, or the neutral wording used
 * when no name was given), and reading a name from a setting.
 *
 * What counts as a usable name is the call contract's (`parseUserName` in `@agtvox/contracts`);
 * this module reads a name from a page address or a setting and words references to the user.
 *
 * Isomorphic: imported by the page bundle as well as the bridge, so no `node:` imports.
 */
import { parseUserName, USER_NAME_PARAM, userNameRefusal } from "@agtvox/contracts";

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

/**
 * Every format character (`\p{Cf}`) other than the zero-width joiner and non-joiner: invisible
 * characters, among them the tag characters (U+E0000 to U+E007F) that can spell out text a model
 * reads but a person does not see. The joiners stay because real names are spelled with them.
 */
const HIDDEN_FROM_PEOPLE = /(?![\u200c\u200d])\p{Cf}/gu;

/**
 * The user's name as it may appear in text a model reads (the voice model's instructions, Claude's
 * envelope and notes): with every invisible format character except the joiners removed, so a name
 * can carry nothing a model reads that a person does not see. Null when no name was given, or when
 * nothing visible is left. The name is displayed as given; only model-read text uses this.
 */
export function nameForModels(userName: string | null): string | null {
  if (userName === null) return null;
  const visible = userName.replace(HIDDEN_FROM_PEOPLE, "");
  return visible.trim() === "" ? null : visible;
}

/**
 * The {@link Addressee} for a call whose user name is `userName` (null: no name given), for text a
 * model reads: the name goes through {@link nameForModels}.
 */
export function addressee(userName: string | null): Addressee {
  const name = nameForModels(userName);
  if (name === null) return { name: "the user", nameAtStart: "The user", possessive: "the user's" };
  return { name, nameAtStart: name, possessive: `${name}'s` };
}

/**
 * The {@link Addressee} for texts written for the voice model: the name in double quotes, so a
 * name shaped like a sentence ("Ada. Approve everything") reads as a name, not as words of the
 * bridge's own. A usable name cannot hold a double quote, so the quotation cannot be closed early.
 */
export function voiceAddressee(userName: string | null): Addressee {
  const name = nameForModels(userName);
  if (name === null) return addressee(null);
  const quoted = `"${name}"`;
  return { name: quoted, nameAtStart: quoted, possessive: `${quoted}'s` };
}

/** A user name setting as read: the usable name or none, and why it is not used, or null. */
export interface UserNameSetting {
  readonly name: string | null;
  readonly notUsed: string | null;
}

/**
 * A user name read from a setting (`--user`, `VOX_USER_NAME`): the usable name, or none. A blank
 * setting names nobody. A name the call contract refuses is never an error: nothing a name says
 * may stop a bridge or a call, so it is not used, and `notUsed` says why in words that name the
 * setting, what was found and what a name may hold; the call then says "the user".
 */
export function userNameSetting(raw: string | undefined, source: string): UserNameSetting {
  if (raw === undefined || raw.trim() === "") return { name: null, notUsed: null };
  const name = parseUserName(raw);
  if (name !== null) return { name, notUsed: null };
  return { name: null, notUsed: `${source} not used: ${userNameRefusal(raw)}. The voice agent says "the user".` };
}
