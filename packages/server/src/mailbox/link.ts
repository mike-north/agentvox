/**
 * The pairing link a laptop bridge hands to a phone, and the schemas of the sealed messages exchanged
 * through the mailbox.
 *
 * A link is the companion page URL plus a fragment `#m=<base64url(JSON)>`. The fragment carries the
 * mailbox id, the AES key, and two presigned S3 URLs; because it is a fragment, browsers never send
 * it to the page host, so the key stays between the two endpoints. Like `crypto.ts` this module is
 * isomorphic: no `node:` imports and no `Buffer`.
 */
import { z } from "zod";
import { KEY_BYTES, fromBase64Url, toBase64Url } from "./crypto.js";

/** Name of the fragment parameter that carries the encoded link. */
export const FRAGMENT_PARAM = "m";

/** Current link format version; decoding rejects any other value so format changes fail closed. */
export const LINK_VERSION = 1;

/** Everything a phone needs to take part in one call's mailbox exchange. */
export interface MailboxLink {
  /** Link format version, always {@link LINK_VERSION}. */
  readonly v: 1;
  /** Unguessable mailbox identifier; also scopes the AAD of every sealed body. */
  readonly id: string;
  /** AES-256 key (`KEY_BYTES` bytes) that seals the offer and answer. */
  readonly key: Uint8Array;
  /** Presigned HTTPS URL the phone PUTs its sealed offer to. */
  readonly offerPutUrl: string;
  /** Presigned HTTPS URL the phone GETs the sealed answer from. */
  readonly answerGetUrl: string;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

const httpsUrlSchema = z.string().refine(isHttpsUrl, "must be an https URL");

const base64UrlKeySchema = z.string().transform((text, ctx) => {
  try {
    const key = fromBase64Url(text);
    if (key.length === KEY_BYTES) return key;
    ctx.addIssue({ code: "custom", message: `key must be ${String(KEY_BYTES)} bytes` });
  } catch {
    ctx.addIssue({ code: "custom", message: "key is not valid base64url" });
  }
  return z.NEVER;
});

/** Wire shape of the fragment JSON; `offer`/`answer` are the short on-the-wire names. */
const linkPayloadSchema = z.object({
  v: z.literal(LINK_VERSION),
  id: z.string().min(1),
  key: base64UrlKeySchema,
  offer: httpsUrlSchema,
  answer: httpsUrlSchema,
});

/**
 * Builds the shareable URL: `pageUrl` (any existing query is preserved) followed by exactly one
 * `#m=<base64url(UTF-8 JSON)>` fragment.
 */
export function encodeLink(pageUrl: string, link: MailboxLink): string {
  const json = JSON.stringify({
    v: link.v,
    id: link.id,
    key: toBase64Url(link.key),
    offer: link.offerPutUrl,
    answer: link.answerGetUrl,
  });
  const base = pageUrl.split("#")[0] ?? pageUrl;
  return `${base}#${FRAGMENT_PARAM}=${toBase64Url(new TextEncoder().encode(json))}`;
}

/**
 * Parses `location.hash` (including the leading `#`) into a link. Returns null, never throws, when the
 * parameter is absent, the payload is malformed, the version differs, the key is not exactly
 * `KEY_BYTES` bytes, or either URL is not https.
 */
export function decodeLink(hash: string): MailboxLink | null {
  const prefix = `#${FRAGMENT_PARAM}=`;
  if (!hash.startsWith(prefix)) return null;
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(fromBase64Url(hash.slice(prefix.length)))) as unknown;
  } catch {
    return null;
  }
  const parsed = linkPayloadSchema.safeParse(json);
  if (!parsed.success) return null;
  const { v, id, key, offer, answer } = parsed.data;
  return { v, id, key, offerPutUrl: offer, answerGetUrl: answer };
}

/** AAD binding a sealed body to the offer role of mailbox `id`, so it cannot be replayed as an answer. */
export function offerAad(id: string): string {
  return `${id}/offer`;
}

/** AAD binding a sealed body to the answer role of mailbox `id`, so it cannot be replayed as an offer. */
export function answerAad(id: string): string {
  return `${id}/answer`;
}

/** Plaintext of the sealed offer a phone uploads: its SDP and a client identifier for the bridge. */
export const OFFER_SCHEMA = z.object({
  sdp: z.string().min(1),
  // The page sends a UUID. The id reaches the laptop's log and becomes the call owner, so only
  // URL-safe characters are accepted: no control characters, spaces or newlines to forge log lines.
  clientId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
});

/** Plaintext of the sealed answer the bridge returns: either its SDP, or a refusal because it is busy. */
export const ANSWER_SCHEMA = z.union([
  z.object({ sdp: z.string().min(1) }),
  z.object({ error: z.literal("busy") }),
]);
