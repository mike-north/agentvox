/**
 * The pairing link a laptop bridge hands to a phone, and the schemas of the sealed messages exchanged
 * through the mailbox.
 *
 * A link is the presigned companion page URL plus a fragment `#m=<version>.<id>.<key>`: the mailbox
 * id and the AES key, both base64url. Because it is a fragment, browsers never send it to the page
 * host, so the key stays between the two endpoints. The link is kept this short so it fits a QR
 * code a phone can scan off a laptop screen.
 *
 * The presigned URLs the phone needs to set the call up (PUT the offer, GET the answer) are not in
 * the link. Each mint uploads its own copy of the page, so the bridge seals the URLs under the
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
 * The call set-up slots are sealed in two layers. The phone's offer and the bridge's answer are
 * sealed under the link key, which every holder of the link has. The bridge accepts only nonblank
 * SDP offers and preserves their bytes, including the final CRLF. The answer's secret part is
 * sealed again under a reply key that only the offer carried (AAD role `claimant-answer`, bound to
 * the mailbox and the attempt), so only the phone that asked can read it. That part holds the SDP,
 * the continuation proof, and the call's own channel ({@link CallRoutes}): the presigned URLs of
 * the call-time objects and the call key that seals them. A link is a credential for joining
 * only: every holder can open the page copy and the outer answer, but none of them carries a
 * route or a key the call itself uses, so once a phone has joined, the link gives nobody else a
 * way to follow or steer that call.
 *
 * Like `crypto.ts` this module is isomorphic: no `node:` imports and no `Buffer`.
 */
import { z } from "zod";
import { KEY_BYTES, fromBase64Url, open, seal, toBase64Url } from "./crypto.js";
import { userNameSchema } from "@agtvox/contracts";

/** Name of the fragment parameter that carries the encoded link. */
export const FRAGMENT_PARAM = "m";

/**
 * Current link format version; decoding rejects any other value so format changes fail closed.
 * Version 3 carries attempts, the phone's reply key and the claimant-answer layer in the offer and
 * answer slots. Version 4 moves the call-time routes out of the page copy and into the claimant
 * answer, with the call key that seals the call-time objects, so a page copy minted for version 3
 * cannot follow a version 4 call and must not try.
 */
export const LINK_VERSION = 4;

/**
 * How many attempts a link accepts, on both ends. The bridge stops polling a link once it has
 * answered an offer, so an attempt at or below one it answered is never answered; the page sends
 * one offer per attempt and none past this. A link its first phone claims, with later attempts to
 * reconnect, needs this to grow and the bridge's poll to keep running.
 */
export const ATTEMPTS_PER_LINK = 1;

/**
 * How long, from accepting a phone's offer, the bridge takes to commit the call to that phone or
 * close the phone's voice session: preparation, queueing and voice setup, within the phone's
 * 60-second answer wait. A phone whose media the bridge has seen waits at least this long for the
 * commit, so it never gives up on a call the bridge can still move to it.
 */
export const PHONE_SETUP_BUDGET_MS = 30_000;

/** Reserve this much signed route life to complete media setup and deliver a final disposition. */
export const ROUTE_REFRESH_MARGIN_MS = 2 * 60_000;

/**
 * How long a phone that has acknowledged its media waits for the bridge's commit before it gives
 * up: the whole setup budget, which began before the acknowledgement could land, plus time for the
 * committed status to be written (retried) and read. Only a bridge that is gone outlasts it.
 */
export const PHONE_COMMIT_WAIT_MS = PHONE_SETUP_BUDGET_MS + 10_000;

/** `name` of the `<meta>` tag in a minted page copy that carries the sealed {@link MailboxRoutes}. */
export const ROUTES_META_NAME = "voice-mailbox-routes";

/** `name` of the `<meta>` tag in a minted page copy that carries the call's sealed user name. */
export const CALLER_META_NAME = "voice-mailbox-caller";

/** Marks a bridge-served phone page whose invitation was requested through a human entry point. */
export const START_ON_OPEN_META_NAME = "voice-mailbox-start-on-open";

/** What the link's fragment carries: enough to find and open this mailbox, nothing more. */
export interface LinkTicket {
  /** Link format version, always {@link LINK_VERSION}. */
  readonly v: typeof LINK_VERSION;
  /** Unguessable mailbox identifier; also scopes the AAD of every sealed body. */
  readonly id: string;
  /** AES-256 key (`KEY_BYTES` bytes) that seals the routes, the caller, the offer and the outer answer. */
  readonly key: Uint8Array;
}

/**
 * The presigned URLs a phone uses to set a call up, sealed into its copy of the page. Every holder
 * of the link can open them, so they reach nothing the call uses once it is up.
 */
export interface MailboxRoutes {
  /** Presigned HTTPS URL the phone PUTs its sealed offer to. */
  readonly offerPutUrl: string;
  /** Presigned HTTPS URL the phone GETs the sealed answer from. */
  readonly answerGetUrl: string;
}

/** Everything a phone needs to offer for a call through the mailbox. */
export type MailboxLink = LinkTicket & MailboxRoutes;

/**
 * The channel of one answered call, which only the phone whose offer was accepted holds: it
 * arrives inside the claimant answer, sealed under that offer's reply key. The bridge mints a
 * fresh call key per answered call; it seals every call-time object (see `call-objects.ts`), so
 * none opens, nor is any accepted, under the link key.
 */
export interface CallRoutes {
  /** The mailbox the call was set up through; scopes the AAD of every call-time object. */
  readonly id: string;
  /** AES-256 key (`KEY_BYTES` bytes) that seals the bridge's status and the phone's desired state and media acknowledgement. */
  readonly callKey: Uint8Array;
  /**
   * Presigned HTTPS URL the phone GETs the bridge's sealed `{ run, rev, state, acks }` from while
   * the call is up.
   */
  readonly statusGetUrl: string;
  /** Presigned HTTPS URL the phone PUTs its sealed desired state `{ seq, muted, call }` to during the call. */
  readonly controlPutUrl: string;
  /**
   * Presigned HTTPS URL the phone PUTs its sealed media acknowledgement to, once, when the call's
   * media is up (see `call-objects.ts`).
   */
  readonly mediaPutUrl: string;
  /** Continuation channel issued only to a page that advertised support. */
  readonly rejoin?: { readonly claim: string; readonly routes: RejoinRoutes; readonly windowMs: number };
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** A mailbox route binds a single operation to an HTTPS object URL. */
export const httpsUrlSchema = z.string().refine(isHttpsUrl, "must be an https URL");

/** Replacement URLs share a signing deadline and travel only under the call channel. */
export const rejoinRoutesSchema = z.strictObject({
  status: httpsUrlSchema,
  control: httpsUrlSchema,
  media: httpsUrlSchema,
  rejoin: httpsUrlSchema,
  rejoinAnswer: httpsUrlSchema,
  page: httpsUrlSchema,
  expiresAt: z.number().int().positive(),
  /** Orders route sets even if refreshed signing credentials have an earlier expiry. */
  revision: z.number().int().positive(),
});
export type RejoinRoutes = z.infer<typeof rejoinRoutesSchema>;

/**
 * Wire shape of the sealed routes JSON; `offer`/`answer` are the short on-the-wire names. Strict,
 * so a page copy can never carry a call-time route to every holder of the link.
 */
const routesPayloadSchema = z.strictObject({
  offer: httpsUrlSchema,
  answer: httpsUrlSchema,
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
  const json = JSON.stringify({ offer: routes.offerPutUrl, answer: routes.answerGetUrl });
  return toBase64Url(await seal(ticket.key, routesAad(ticket.id), json));
}

/**
 * Opens sealed routes and joins them with the ticket. Throws when they do not open under the
 * ticket's key for this mailbox, or either URL is not https.
 */
export async function openRoutes(ticket: LinkTicket, sealed: string): Promise<MailboxLink> {
  const json = await open(ticket.key, routesAad(ticket.id), fromBase64Url(sealed));
  const { offer, answer } = routesPayloadSchema.parse(JSON.parse(json));
  return { ...ticket, offerPutUrl: offer, answerGetUrl: answer };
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

/** Carries the minting action's pickup choice in the invitation's own pinned page copy. */
export function embedStartOnOpen(html: string): string {
  return embedMeta(html, START_ON_OPEN_META_NAME, "yes", "the pickup choice");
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
 * an answer or moved to another mailbox. Status bodies are sealed under the call key, not the
 * link key.
 */
export function statusAad(id: string): string {
  return `${id}/status`;
}

/**
 * AAD binding a sealed body to the control role of mailbox `id`, so the phone's desired state cannot be
 * replayed as an offer or moved to another mailbox. Control bodies are sealed under the call key,
 * not the link key.
 */
export function controlAad(id: string): string {
  return `${id}/control`;
}

/**
 * AAD binding a sealed body to the media role of mailbox `id`: the phone's one-time statement that
 * its media is up. A distinct role keeps it from being read as desired state (or desired state as
 * it). Media bodies are sealed under the call key, not the link key.
 */
export function mediaAad(id: string): string {
  return `${id}/media`;
}

/**
 * A client id as the page sends it (a UUID). The id reaches the laptop's log and becomes the call
 * owner, so only URL-safe characters are accepted: no control characters, spaces or newlines to
 * forge log lines.
 */
const clientIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

/** Base64url text that decodes to exactly `KEY_BYTES` bytes: an AES-256 key or a claim. */
export const keyTextSchema = z.string().refine((text) => {
  if (!BASE64URL.test(text)) return false;
  try {
    return fromBase64Url(text).length === KEY_BYTES;
  } catch {
    return false;
  }
}, `must be ${String(KEY_BYTES)} bytes of base64url`);

/** Base64url text of a sealed body, as one sealed layer carries another. */
const sealedTextSchema = z.string().regex(BASE64URL);

/**
 * Plaintext of the sealed offer a phone uploads, under the link key (AAD role `offer`).
 *
 * - `attempt` numbers the phone's tries at this link, from 1. The bridge answers an attempt only
 *   once, and never one at or below an attempt it accepted.
 * - `replyKey` is a fresh AES-256 key the phone makes for this attempt. The bridge seals the
 *   secret part of its answer under it, so only the phone that sent this offer can read it, not
 *   every holder of the link.
 * - `rejoin` advertises support for the call-time replacement handshake. Initial offers do not
 *   prove continuity, even when a legacy offer carries the reserved `claim` field.
 * - `user` is the call's user name when the page knows one (from its sealed caller).
 */
export const OFFER_SCHEMA = z.object({
  /** Opts into drop state; older bridges ignore this additive offer field. */
  callDrop: z.literal(true).optional(),
  /** Opts into phone rejoin and its call-time routes. */
  rejoin: z.literal(true).optional(),
  /** Opts into standby status on the phone. */
  standby: z.literal(true).optional(),
  attempt: z.number().int().positive(),
  sdp: z.string().refine((value) => value.trim().length > 0, "sdp must not be blank"),
  clientId: clientIdSchema,
  user: userNameSchema.optional(),
  replyKey: keyTextSchema,
  claim: keyTextSchema.optional(),
});

/** A phone's offer, as the bridge reads it. */
export type MailboxOffer = z.infer<typeof OFFER_SCHEMA>;

/**
 * Plaintext of the sealed answer the bridge returns, under the link key (AAD role `answer`). Any
 * holder of the link can open it, so it says only which phone and attempt it answers (`to` is that
 * offer's `clientId`) and how: `accepted` holds the claimant-answer layer ({@link
 * CLAIMANT_ANSWER_SCHEMA}) sealed under the offer's reply key, as base64url; `refused: "busy"`
 * means another phone already holds the bridge's call; `refused: "stopping"` means the bridge has
 * agreed to stop and takes no new call. A phone that finds an answer addressed to
 * another `clientId` knows another phone took the link. `{ cancelled: true }` instead retires
 * the whole mailbox, independent of recipient and attempt; it never contains SDP.
 */
export const ANSWER_SCHEMA = z.union([
  // A mailbox-wide terminal disposition, authenticated before claimant/attempt selection.
  z.strictObject({ cancelled: z.literal(true) }),
  z.strictObject({
    attempt: z.number().int().positive(),
    to: clientIdSchema,
    outcome: z.union([z.strictObject({ accepted: sealedTextSchema }), z.strictObject({ refused: z.enum(["busy", "stopping", "start-failed"]) })]),
  }),
]);

/** A claimant-bound answer or a mailbox-wide cancellation, as the phone reads it. */
export type MailboxAnswer = z.infer<typeof ANSWER_SCHEMA>;

/**
 * Wire shape of the call's channel inside the claimant answer ({@link CallRoutes}): the call key
 * as base64url, and the status GET, control PUT and media PUT URLs under their short names.
 */
const callChannelSchema = z.strictObject({
  key: keyTextSchema, status: httpsUrlSchema, control: httpsUrlSchema, media: httpsUrlSchema,
  routes: rejoinRoutesSchema.optional(),
  windowMs: z.number().nonnegative().optional(),
});

/**
 * Plaintext of the inner layer of an accepted answer, sealed under the offer's reply key: the SDP
 * answer that opens the call, the call's channel (`call`, see {@link CallRoutes}), and the
 * reconnect credential for a phone page that advertised continuation support.
 */
export const CLAIMANT_ANSWER_SCHEMA = z.object({
  sdp: z.string().min(1),
  call: callChannelSchema,
  claim: keyTextSchema.optional(),
});

/** The part of an accepted answer only the phone that sent the offer can read. */
export type ClaimantAnswer = z.infer<typeof CLAIMANT_ANSWER_SCHEMA>;

/** The call's channel as it travels in a {@link ClaimantAnswer}. */
export function callChannelOf(routes: CallRoutes): ClaimantAnswer["call"] {
  return {
    key: toBase64Url(routes.callKey), status: routes.statusGetUrl, control: routes.controlPutUrl, media: routes.mediaPutUrl,
    ...(routes.rejoin === undefined ? {} : { routes: routes.rejoin.routes, windowMs: routes.rejoin.windowMs }),
  };
}

/** The {@link CallRoutes} of mailbox `id` that a claimant answer carries. */
export function callRoutesOf(id: string, answer: ClaimantAnswer): CallRoutes {
  return {
    id,
    callKey: fromBase64Url(answer.call.key),
    statusGetUrl: answer.call.status,
    controlPutUrl: answer.call.control,
    mediaPutUrl: answer.call.media,
    ...(answer.claim === undefined || answer.call.routes === undefined || answer.call.windowMs === undefined ? {} : {
      rejoin: { claim: answer.claim, routes: answer.call.routes, windowMs: answer.call.windowMs },
    }),
  };
}

/**
 * AAD binding the claimant answer to mailbox `id` and the offer's `attempt`, so an inner layer
 * cannot be moved to another mailbox or replayed as another attempt's answer.
 */
export function claimantAnswerAad(id: string, attempt: number): string {
  return `${id}/claimant-answer/${String(attempt)}`;
}

/** Seals `answer` under the offer's reply key, as base64url text for the outer answer's `accepted`. */
export async function sealClaimantAnswer(replyKey: Uint8Array, id: string, attempt: number, answer: ClaimantAnswer): Promise<string> {
  return toBase64Url(await seal(replyKey, claimantAnswerAad(id, attempt), JSON.stringify(answer)));
}

/**
 * Opens the claimant answer of an accepted answer. Throws when it does not open under `replyKey`
 * for this mailbox and attempt, or its plaintext is not a claimant answer.
 */
export async function openClaimantAnswer(replyKey: Uint8Array, id: string, attempt: number, sealed: string): Promise<ClaimantAnswer> {
  const json = await open(replyKey, claimantAnswerAad(id, attempt), fromBase64Url(sealed));
  return CLAIMANT_ANSWER_SCHEMA.parse(JSON.parse(json));
}
