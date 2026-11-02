/**
 * The pairing link a laptop bridge hands to a phone, and the schemas of the sealed messages exchanged
 * through the mailbox.
 *
 * A link is the presigned companion page URL plus a fragment `#m=<version>.<id>.<key>`: the mailbox
 * id and the AES key, both base64url. Because it is a fragment, browsers never send it to the page
 * host, so the key stays between the two endpoints. The link is kept this short so it fits a QR
 * code a phone can scan off a laptop screen.
 *
 * The presigned URLs the phone needs (PUT the offer, GET the answer, and during the call GET the
 * bridge's live status and PUT its own controls, such as mute) are not in the link. Each mint uploads its own copy of the page, so the bridge seals the URLs under the
 * link's key and embeds them in that copy as a `<meta>` tag ({@link ROUTES_META_NAME}); the page
 * opens them with the key from its fragment. The bucket therefore still holds only ciphertext.
 *
 * The page copy can also carry the call's user name, sealed the same way in its own `<meta>` tag
 * ({@link CALLER_META_NAME}) under its own AAD, so a phone answering a link minted by a named
 * laptop page addresses the same person. The phone sends that name back in its sealed offer.
 * The link itself never carries the name: the page URL is presigned (an added query parameter
 * would break its signature and reach the storage host's logs in plain text), and the fragment
 * stays as short as the QR code needs.
 *
 * Like `crypto.ts` this module is isomorphic: no `node:` imports and no `Buffer`.
 */
import { z } from "zod";
import { userNameSchema } from "../core/user-name.js";
import { KEY_BYTES, fromBase64Url, open, seal, toBase64Url } from "./crypto.js";

/** Name of the fragment parameter that carries the encoded link. */
export const FRAGMENT_PARAM = "m";

/** Current link format version; decoding rejects any other value so format changes fail closed. */
export const LINK_VERSION = 2;

/** `name` of the `<meta>` tag in a minted page copy that carries the sealed {@link MailboxRoutes}. */
export const ROUTES_META_NAME = "voice-mailbox-routes";

/** `name` of the `<meta>` tag in a minted page copy that carries the call's sealed user name. */
export const CALLER_META_NAME = "voice-mailbox-caller";

/** What the link's fragment carries: enough to find and open this mailbox, nothing more. */
export interface LinkTicket {
  /** Link format version, always {@link LINK_VERSION}. */
  readonly v: typeof LINK_VERSION;
  /** Unguessable mailbox identifier; also scopes the AAD of every sealed body. */
  readonly id: string;
  /** AES-256 key (`KEY_BYTES` bytes) that seals the routes, the offer and the answer. */
  readonly key: Uint8Array;
}

/** The presigned URLs a phone uses for the exchange, sealed into its copy of the page. */
export interface MailboxRoutes {
  /** Presigned HTTPS URL the phone PUTs its sealed offer to. */
  readonly offerPutUrl: string;
  /** Presigned HTTPS URL the phone GETs the sealed answer from. */
  readonly answerGetUrl: string;
  /**
   * Presigned HTTPS URL the phone GETs the bridge's sealed live status from while the call is
   * up; null for a page minted before the bridge published status, which then shows the bridge
   * and session as unknown.
   */
  readonly statusGetUrl: string | null;
  /**
   * Presigned HTTPS URL the phone PUTs its sealed controls to during the call (its mute state,
   * so the laptop's band follows the phone); null for a page minted before controls existed.
   */
  readonly controlPutUrl: string | null;
}

/** Everything a phone needs to take part in one call's mailbox exchange. */
export type MailboxLink = LinkTicket & MailboxRoutes;

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

const httpsUrlSchema = z.string().refine(isHttpsUrl, "must be an https URL");

/** Wire shape of the sealed routes JSON; `offer`/`answer`/`status` are the short on-the-wire names. */
const routesPayloadSchema = z.object({
  offer: httpsUrlSchema,
  answer: httpsUrlSchema,
  status: httpsUrlSchema.optional(),
  control: httpsUrlSchema.optional(),
});

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * Builds the shareable URL: `pageUrl` (any existing query is preserved) followed by exactly one
 * `#m=<version>.<id>.<base64url key>` fragment.
 */
export function encodeLink(pageUrl: string, ticket: LinkTicket): string {
  const base = pageUrl.split("#")[0] ?? pageUrl;
  return `${base}#${FRAGMENT_PARAM}=${String(ticket.v)}.${ticket.id}.${toBase64Url(ticket.key)}`;
}

/**
 * Parses `location.hash` (including the leading `#`) into a ticket. Returns null, never throws, when
 * the parameter is absent or malformed, the version differs, the id is not base64url, or the key is
 * not exactly `KEY_BYTES` bytes of base64url.
 */
export function decodeLink(hash: string): LinkTicket | null {
  const prefix = `#${FRAGMENT_PARAM}=`;
  if (!hash.startsWith(prefix)) return null;
  const parts = hash.slice(prefix.length).split(".");
  if (parts.length !== 3) return null;
  const [version, id, keyText] = parts as [string, string, string];
  if (version !== String(LINK_VERSION) || !BASE64URL.test(id) || !BASE64URL.test(keyText)) return null;
  let key: Uint8Array;
  try {
    key = fromBase64Url(keyText);
  } catch {
    return null;
  }
  if (key.length !== KEY_BYTES) return null;
  return { v: LINK_VERSION, id, key };
}

/** AAD binding the sealed routes to mailbox `id`, so they cannot be swapped in from another mailbox. */
export function routesAad(id: string): string {
  return `${id}/routes`;
}

/** Seals `routes` under the ticket's key, as base64url text for the page's `<meta>` tag. */
export async function sealRoutes(ticket: LinkTicket, routes: MailboxRoutes): Promise<string> {
  const json = JSON.stringify({
    offer: routes.offerPutUrl,
    answer: routes.answerGetUrl,
    ...(routes.statusGetUrl !== null ? { status: routes.statusGetUrl } : {}),
    ...(routes.controlPutUrl !== null ? { control: routes.controlPutUrl } : {}),
  });
  return toBase64Url(await seal(ticket.key, routesAad(ticket.id), json));
}

/**
 * Opens sealed routes and joins them with the ticket. Throws when they do not open under the
 * ticket's key for this mailbox, or either URL is not https.
 */
export async function openRoutes(ticket: LinkTicket, sealed: string): Promise<MailboxLink> {
  const json = await open(ticket.key, routesAad(ticket.id), fromBase64Url(sealed));
  const { offer, answer, status, control } = routesPayloadSchema.parse(JSON.parse(json));
  return {
    ...ticket,
    offerPutUrl: offer,
    answerGetUrl: answer,
    statusGetUrl: status ?? null,
    controlPutUrl: control ?? null,
  };
}

/**
 * Inserts the sealed routes into a page copy as `<meta name="{@link ROUTES_META_NAME}">` just
 * before its first `</head>`. Base64url needs no attribute escaping. Throws if there is no
 * `</head>`, since a page without the routes could never place a call.
 */
export function embedRoutes(html: string, sealed: string): string {
  return embedMeta(html, ROUTES_META_NAME, sealed, "the mailbox routes");
}

/**
 * Inserts the sealed caller ({@link sealCaller}) into a page copy as
 * `<meta name="{@link CALLER_META_NAME}">` just before its first `</head>`. Throws if there is no
 * `</head>`.
 */
export function embedCaller(html: string, sealed: string): string {
  return embedMeta(html, CALLER_META_NAME, sealed, "the caller");
}

/** Inserts `<meta name content>` before the first `</head>`; base64url content needs no escaping. */
function embedMeta(html: string, name: string, content: string, what: string): string {
  const at = html.indexOf("</head>");
  if (at === -1) throw new Error(`The remote page has no </head> to carry ${what}`);
  return `${html.slice(0, at)}<meta name="${name}" content="${content}" />\n${html.slice(at)}`;
}

/** AAD binding the sealed caller to mailbox `id`, so it cannot be swapped in from another mailbox. */
export function callerAad(id: string): string {
  return `${id}/caller`;
}

/** Plaintext of the sealed caller in a page copy: the user name of the call the link is for. */
export const CALLER_SCHEMA = z.object({ user: userNameSchema });

/** Seals the call's user name under the ticket's key, as base64url text for the page's `<meta>` tag. */
export async function sealCaller(ticket: LinkTicket, userName: string): Promise<string> {
  return toBase64Url(await seal(ticket.key, callerAad(ticket.id), JSON.stringify({ user: userName })));
}

/**
 * Opens a sealed caller and returns its user name. Throws when it does not open under the
 * ticket's key for this mailbox, or the name inside is not a usable user name.
 */
export async function openCaller(ticket: LinkTicket, sealed: string): Promise<string> {
  const json = await open(ticket.key, callerAad(ticket.id), fromBase64Url(sealed));
  return CALLER_SCHEMA.parse(JSON.parse(json)).user;
}

/** AAD binding a sealed body to the offer role of mailbox `id`, so it cannot be replayed as an answer. */
export function offerAad(id: string): string {
  return `${id}/offer`;
}

/** AAD binding a sealed body to the answer role of mailbox `id`, so it cannot be replayed as an offer. */
export function answerAad(id: string): string {
  return `${id}/answer`;
}

/**
 * AAD binding a sealed body to the status role of mailbox `id`, so a status cannot be replayed as
 * an answer or moved to another mailbox.
 */
export function statusAad(id: string): string {
  return `${id}/status`;
}

/**
 * AAD binding a sealed body to the control role of mailbox `id`, so the phone's controls cannot be
 * replayed as an offer or moved to another mailbox.
 */
export function controlAad(id: string): string {
  return `${id}/control`;
}

/**
 * Plaintext of the sealed controls a phone writes during its call. `seq` rises with each write,
 * so the laptop acts on a change once and ignores an older object read late.
 */
export const CONTROL_SCHEMA = z.object({ seq: z.number().int().positive(), muted: z.boolean() });

/**
 * Plaintext of the sealed offer a phone uploads: its SDP, a client identifier for the bridge, and
 * the call's user name when the page knows one (from its sealed caller).
 */
export const OFFER_SCHEMA = z.object({
  sdp: z.string().min(1),
  // The page sends a UUID. The id reaches the laptop's log and becomes the call owner, so only
  // URL-safe characters are accepted: no control characters, spaces or newlines to forge log lines.
  clientId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
  user: userNameSchema.optional(),
});

/** Plaintext of the sealed answer the bridge returns: either its SDP, or a refusal because it is busy. */
export const ANSWER_SCHEMA = z.union([
  z.object({ sdp: z.string().min(1) }),
  z.object({ error: z.literal("busy") }),
]);
