/**
 * The phone side of a remote call's SDP exchange, carried through the S3 mailbox named by a
 * remote link.
 *
 * The page seals `{ attempt, sdp, clientId, user?, replyKey }` under the link's key (AAD bound to
 * the offer role) and PUTs it to the presigned offer URL, then polls the presigned answer URL until
 * the laptop has sealed its answer there. The storage layer only ever sees ciphertext. The answer
 * names the `clientId` and attempt it is for: another phone's means the link was taken; this
 * page's holds either OpenAI's SDP and the call's own channel (its call-time URLs and call key),
 * sealed under the attempt's fresh reply key so no other holder of the link can read them, or a
 * busy refusal. Anything that does not open under the expected key
 * and role is rejected rather than trusted. A link carries one attempt on the page too: once its
 * offer has been uploaded, the exchange refuses to upload another. The failures a person can act on
 * carry the spec's wording as their message, so the page can show `err.message` as-is. During the
 * call the transport's call connection (`mailbox-connection.ts`) follows the bridge's sealed state
 * and states the phone's own mute and hang-up back, over the channel the accepted answer carried;
 * a page whose offer was not accepted has no channel, so its call connection reads and says
 * nothing. The `user` in the offer is the call's user
 * name sealed into the page copy when the link was minted (see `CALLER_META_NAME`), so the phone's
 * call addresses the same person as the laptop page that minted it. A strict sealed cancellation
 * instead retires the whole mailbox, before claimant/attempt selection. Answer reads bypass caches
 * so an already-polling phone can observe this terminal disposition promptly.
 *
 * An accepted call is the phone's only once the bridge commits it: when the phone's media is up,
 * the page writes its media acknowledgement and waits until the bridge's first status opens
 * under the call key, which the bridge writes only on committing the call to this phone (see
 * `call-objects.ts`). The voice client keeps the microphone silent until then.
 */
import { openMailboxState, sealMediaReady } from "../mailbox/call-objects.js";
import { optional } from "../util/optional.js";
import { newKey, open, seal, toBase64Url } from "../mailbox/crypto.js";
import {
  ANSWER_SCHEMA,
  ATTEMPTS_PER_LINK,
  PHONE_COMMIT_WAIT_MS,
  answerAad,
  offerAad,
  openCaller,
  openClaimantAnswer,
  openRoutes,
  callRoutesOf,
  type CallRoutes,
  type ClaimantAnswer,
  type LinkTicket,
  type MailboxAnswer,
  type MailboxLink,
} from "../mailbox/link.js";
import { MailboxConnection } from "./mailbox-connection.js";
import { openRejoinResponse } from "../mailbox/rejoin-wire.js";
import { newClientId, type BridgeFollower, type CallBridgeLink, type SdpExchange, type Transport } from "./transport-types.js";

/** Interval between GETs of the answer object. */
export const ANSWER_POLL_MS = 1000;
/** How long after the offer is uploaded the page waits for the laptop's answer. */
export const ANSWER_WAIT_MS = 60_000;

/** The offer PUT was refused (403): the presigned URL has expired, so the link is spent. */
export class LinkExpiredError extends Error {
  constructor() {
    super("This link has expired; ask the laptop for a fresh one.");
    this.name = "LinkExpiredError";
  }
}

/** The laptop retired this mailbox; another attempt cannot restore its authority. */
export class LinkCancelledError extends Error {
  constructor() {
    super("This link was cancelled; ask the laptop for a fresh link.");
    this.name = "LinkCancelledError";
  }
}

/** No answer within {@link ANSWER_WAIT_MS}: the laptop is not polling this mailbox. */
export class NoAnswerError extends Error {
  constructor() {
    super("The laptop did not answer; it may be asleep, restarted, or the link is stale.");
    this.name = "NoAnswerError";
  }
}

/**
 * The link cannot carry a call any more: this page already uploaded its one offer, or the page
 * was served for a remote link but loaded without one (the fragment was stripped when the page
 * first used it, so this is a reload, or the link was mangled). There is nothing to call.
 */
export class LinkSpentError extends Error {
  constructor() {
    super("This link has been used or has expired; ask the laptop for a fresh one.");
    this.name = "LinkSpentError";
  }
}

/**
 * The answer object did not open under the link's key for the answer role, or its plaintext is not
 * an answer: tampered, corrupt, or not from the laptop. The underlying WebCrypto or schema error
 * is kept as `cause`; its text means nothing to the person holding the phone.
 */
export class AnswerUnreadableError extends Error {
  constructor(cause: unknown) {
    super("The laptop's answer could not be read; ask for a fresh link.", { cause });
    this.name = "AnswerUnreadableError";
  }
}

/**
 * The page's sealed routes are missing or do not open under the link's key: the link and the page
 * copy do not belong together (mangled link, or a page reached some other way). The underlying
 * error is kept as `cause`.
 */
export class LinkUnreadableError extends Error {
  constructor(cause?: unknown) {
    super("This link could not be read; ask the laptop for a fresh one.", { cause });
    this.name = "LinkUnreadableError";
  }
}

/**
 * The laptop answered another phone's offer for this link: another holder of the link opened it
 * first, so this phone cannot take the call. The answer said so by addressing another `clientId`.
 */
export class LinkTakenError extends Error {
  constructor() {
    super("This link is already in use on another phone. Ask for a new link on the laptop.");
    this.name = "LinkTakenError";
  }
}

/** The laptop answered with a refusal because another phone already holds the call. */
export class LaptopBusyError extends Error {
  constructor() {
    super("Another phone already has this call.");
    this.name = "LaptopBusyError";
  }
}

/** The laptop answered with a refusal because its Agent Vox has agreed to stop and takes no new call. */
export class LaptopStoppingError extends Error {
  constructor() {
    super("Agent Vox on the laptop is stopping.");
    this.name = "LaptopStoppingError";
  }
}

/** The bridge could not open the voice session for this offer. */
export class PhoneStartFailedError extends Error {
  constructor() {
    super("Couldn't start the call on your phone.");
    this.name = "PhoneStartFailedError";
  }
}

/**
 * Timer functions the poll uses; injectable for tests. Called as methods, so the default
 * (`globalThis`) keeps the receiver browsers require.
 */
export type PollTimers = Pick<typeof globalThis, "setTimeout" | "clearTimeout">;

/**
 * Content of the sealed `<meta>` tags in a remote link's page copy: its routes
 * (`ROUTES_META_NAME`) and the call's user name (`CALLER_META_NAME`), each null when absent.
 */
export interface PageSeals {
  readonly routes: string | null;
  readonly caller: string | null;
}

/**
 * A mailbox {@link SdpExchange}: an accepted answer also yields the call's channel, which only
 * this attempt's page can open.
 */
export interface MailboxSdpExchange {
  (...args: Parameters<SdpExchange>): Promise<{ sdp: string; call: CallRoutes }>;
  /** Whether every attempt the link allows has gone out, so no later call can send an offer. */
  readonly spent: () => boolean;
}

/**
 * Builds the {@link MailboxSdpExchange} for `link`, whose offers name the call's user `userName` (null:
 * none). A 403 on the offer PUT is {@link LinkExpiredError};
 * any other refused PUT fails with its status. While waiting, a 404 or 403 on the answer GET means
 * "not there yet" (S3 answers 403 for a missing object when the signer may not list the bucket),
 * as does a network error; any other status fails. A busy refusal is {@link LaptopBusyError}, and
 * no answer within {@link ANSWER_WAIT_MS} of the upload is {@link NoAnswerError}, which also cuts
 * off a GET that has stalled. An answer that does not open or is not an answer is
 * {@link AnswerUnreadableError}. Aborting the caller's signal stops the PUT or the poll at once and
 * rejects with the signal's reason.
 *
 * Each call is one attempt: it seals `{ attempt, sdp, clientId, user?, replyKey }` with a fresh
 * reply key, and reads only the answer addressed to this `clientId` and attempt, whose SDP and call
 * channel it opens with that reply key. An answer to another `clientId` means another phone took the link
 * ({@link LinkTakenError}); an answer to another attempt is not this one's and the poll keeps
 * waiting. The exchange sends one offer per attempt and at most `ATTEMPTS_PER_LINK` attempts: once
 * it has sent the last, every later call rejects with {@link LinkSpentError} without touching the
 * network. A further offer to the same mailbox would go unread (the laptop stops reading a link
 * once it has answered), and an answer the page then found would be an earlier attempt's, which
 * cannot fit the new connection.
 */
export function mailboxExchange(
  link: MailboxLink,
  userName: string | null,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
  timers: PollTimers = globalThis,
  rejoin = false,
): MailboxSdpExchange {
  /** Attempts whose offer PUT has gone out; past `ATTEMPTS_PER_LINK` the link is spent for this page. */
  let attemptsSent = 0;
  const spent = (): boolean => attemptsSent >= ATTEMPTS_PER_LINK;
  const exchange = async (sdp: string, clientId: string, signal: AbortSignal): Promise<{ sdp: string; call: CallRoutes }> => {
    signal.throwIfAborted();
    // A fresh key per attempt: only this attempt's offer carries it, so only this page can open
    // the SDP answer, whoever else holds the link.
    const replyKey = newKey();
    const base = { callDrop: true, standby: true, ...(rejoin ? { rejoin: true } : {}), attempt: attemptsSent + 1, sdp, clientId, replyKey: toBase64Url(replyKey) };
    const offer = await seal(link.key, offerAad(link.id), JSON.stringify(userName === null ? base : { ...base, user: userName }));
    signal.throwIfAborted();
    // Checked after the seal so two attempts started together cannot both send an offer.
    // An attempt sealed under a number another call has since taken would be answered as that
    // one, so it is refused rather than sent.
    if (attemptsSent >= ATTEMPTS_PER_LINK || attemptsSent + 1 !== base.attempt) throw new LinkSpentError();
    attemptsSent += 1;
    const { attempt } = base;
    const put = await fetchFn(link.offerPutUrl, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: offer.slice(),
      signal,
    });
    if (put.status === 403) throw new LinkExpiredError();
    if (!put.ok) throw new Error(`Uploading the call offer failed (${String(put.status)}).`);

    // One signal for the whole wait: the caller giving up, or the deadline passing, aborts it,
    // and its reason is what the exchange rejects with.
    const wait = new AbortController();
    const forward = (): void => {
      wait.abort(signal.reason);
    };
    signal.addEventListener("abort", forward, { once: true });
    if (signal.aborted) forward();
    const deadline = timers.setTimeout(() => {
      wait.abort(new NoAnswerError());
    }, ANSWER_WAIT_MS);
    try {
      for (;;) {
        wait.signal.throwIfAborted();
        const res = await fetchFn(link.answerGetUrl, { cache: "no-store", signal: wait.signal }).catch(() => null);
        wait.signal.throwIfAborted();
        if (res?.ok === true) {
          const answer = await readAnswer(link, new Uint8Array(await res.arrayBuffer()));
          if ("cancelled" in answer) throw new LinkCancelledError();
          if (answer.to !== clientId) throw new LinkTakenError();
          if (answer.attempt === attempt) {
            if ("refused" in answer.outcome) {
              switch (answer.outcome.refused) {
                case "stopping": throw new LaptopStoppingError();
                case "busy": throw new LaptopBusyError();
                case "start-failed": throw new PhoneStartFailedError();
              }
            }
            const accepted = await readClaimantAnswer(link, replyKey, attempt, answer.outcome.accepted);
            return { sdp: accepted.sdp, call: callRoutesOf(link.id, accepted) };
          }
          // Another of this page's attempts: not this one's answer yet.
        } else if (res !== null && res.status !== 404 && res.status !== 403) {
          throw new Error(`Fetching the call answer failed (${String(res.status)}).`);
        }
        await sleep(ANSWER_POLL_MS, wait.signal, timers);
      }
    } finally {
      timers.clearTimeout(deadline);
      signal.removeEventListener("abort", forward);
    }
  };
  return Object.assign(exchange, { spent });
}

/** Opens and validates a sealed answer body; anything unusable is {@link AnswerUnreadableError}. */
async function readAnswer(link: MailboxLink, body: Uint8Array): Promise<MailboxAnswer> {
  try {
    return ANSWER_SCHEMA.parse(JSON.parse(await open(link.key, answerAad(link.id), body)));
  } catch (err) {
    throw new AnswerUnreadableError(err);
  }
}

/**
 * Opens the inner layer of an accepted answer with this attempt's reply key; one that does not
 * open (it was not sealed to this offer) is {@link AnswerUnreadableError}.
 */
async function readClaimantAnswer(link: MailboxLink, replyKey: Uint8Array, attempt: number, sealed: string): Promise<ClaimantAnswer> {
  try {
    return await openClaimantAnswer(replyKey, link.id, attempt, sealed);
  } catch (err) {
    throw new AnswerUnreadableError(err);
  }
}

/** Resolves after `ms`, or as soon as `signal` aborts (the caller then checks the signal). */
function sleep(ms: number, signal: AbortSignal, timers: PollTimers): Promise<void> {
  return new Promise((resolve) => {
    const timer = timers.setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done(): void {
      timers.clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

/**
 * Transport for a page opened from a remote link: the mailbox is its only channel to the laptop.
 * `seals` holds the page copy's sealed `<meta>` content. The routes are opened on the first
 * exchange, once, so concurrent attempts share one one-shot exchange; if they cannot be opened
 * every attempt fails with {@link LinkUnreadableError}. The caller is opened with them; a caller
 * that is absent or does not open leaves the call unnamed rather than failing it, since the name
 * only changes how the user is addressed.
 *
 * The call connection runs on the channel the accepted answer carried. It waits for the exchange:
 * an accepted attempt gives it the channel. Once the link can carry no call (its routes do not
 * open, or its one attempt went out and was not accepted), it has none, reads nothing, and settles
 * every command `failed`. An attempt abandoned before its offer went out leaves it waiting.
 */
export function mailboxTransport(
  ticket: LinkTicket,
  seals: PageSeals,
  clientId: string = newClientId(),
  fetchFn?: typeof fetch,
  continuation?: PhoneContinuation,
): Transport {
  let routes: Promise<MailboxLink> | null = null;
  const link = (): Promise<MailboxLink> => (routes ??= openPageRoutes(ticket, seals.routes));
  let inner: Promise<MailboxSdpExchange> | null = null;
  let settleCall: (call: CallRoutes | null) => void = () => undefined;
  const call = new Promise<CallRoutes | null>((resolve) => {
    settleCall = resolve;
  });
  let attemptsInFlight = 0;
  // Until the exchange is built, a failure can only be routes that do not open: no call, ever.
  let spent = (): boolean => true;
  const exchange: SdpExchange = async (sdp, cid, signal) => {
    attemptsInFlight += 1;
    try {
      inner ??= Promise.all([link(), openPageCaller(ticket, seals.caller)]).then(([opened, userName]) => {
        const built = mailboxExchange(opened, userName, fetchFn, globalThis, continuation !== undefined);
        spent = built.spent;
        return built;
      });
      const accepted = await (await inner)(sdp, cid, signal);
      settleCall(accepted.call);
      return {
        sdp: accepted.sdp,
        claimCall: async (acknowledging) => {
          await claimCall(accepted.call, signal, acknowledging, fetchFn ?? ((input, init) => fetch(input, init)));
          continuation?.joined(accepted.call);
        },
      };
    } finally {
      attemptsInFlight -= 1;
      // A promise settles once: after an accepted attempt this changes nothing.
      if (attemptsInFlight === 0 && spent()) settleCall(null);
    }
  };
  const callBridge = (follower: BridgeFollower): CallBridgeLink => callConnection(call, follower, fetchFn, continuation);
  return { mode: "mailbox", clientId, userName: null, exchange, bridge: null, callBridge };
}

/**
 * How often a phone whose media is up looks for the bridge's commit. Short, because its microphone
 * is silent until it sees it.
 */
export const COMMIT_POLL_MS = 250;

/**
 * Longest one acknowledgement send or status read of a claim may take before it is abandoned and
 * tried again, so one stalled request cannot use up the phone's whole commit wait.
 */
export const CLAIM_REQUEST_TIMEOUT_MS = 5_000;

/**
 * `fetchFn` bounded by {@link CLAIM_REQUEST_TIMEOUT_MS} as well as by `signal`: whether it
 * succeeded and its body, or null when it failed, stalled or was aborted.
 */
async function boundedFetch(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  timers: PollTimers,
): Promise<{ readonly ok: boolean; readonly bytes: Uint8Array } | null> {
  if (signal.aborted) return null;
  const request = new AbortController();
  const abort = (): void => { request.abort(signal.reason); };
  signal.addEventListener("abort", abort, { once: true });
  const timer = timers.setTimeout(() => { request.abort(); }, CLAIM_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchFn(url, { ...init, signal: request.signal });
    // The body is read within the same bound: a stalled body is a stalled request.
    return { ok: response.ok, bytes: new Uint8Array(await response.arrayBuffer()) };
  } catch {
    return null;
  } finally {
    timers.clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

/**
 * Tells the bridge this phone's media is up (its media acknowledgement, sealed under the call key),
 * calling `acknowledging` with {@link PHONE_COMMIT_WAIT_MS} as it first sends it, and resolves once
 * the bridge has committed the call to this phone: its status opens under the call key. From the
 * first send the acknowledgement may have landed, so the bridge decides: a send that fails or
 * loses its response is never final, only sent again with each status poll until one is
 * accepted. Aborting `signal` (the attempt ending, or the caller's wait running out) stops it and
 * rejects with the signal's reason.
 */
async function claimCall(
  channel: CallRoutes,
  signal: AbortSignal,
  acknowledging: (waitMs: number) => void,
  fetchFn: typeof fetch,
  timers: PollTimers = globalThis,
): Promise<void> {
  const body = await sealMediaReady(channel.callKey, channel.id);
  signal.throwIfAborted();
  // The acknowledgement can reach the bridge before its response reaches this page.
  acknowledging(PHONE_COMMIT_WAIT_MS);
  let acknowledged = false;
  for (;;) {
    if (!acknowledged) {
      const response = await boundedFetch(fetchFn, channel.mediaPutUrl, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: body.slice(),
      }, signal, timers);
      acknowledged = response?.ok === true;
    }
    signal.throwIfAborted();
    const status = await boundedFetch(fetchFn, channel.statusGetUrl, { cache: "no-store" }, signal, timers);
    signal.throwIfAborted();
    if (status?.ok === true) {
      const committed = await openMailboxState(channel.callKey, channel.id, status.bytes).then(() => true, () => false);
      if (committed) return;
    }
    // A committed handover can fail before this phone reads status. Its call-wide ending
    // stays available after status erasure, so capture does not wait out the commit budget.
    const endingUrl = channel.rejoin?.routes.rejoinAnswer;
    if (endingUrl !== undefined) {
      const ending = await boundedFetch(fetchFn, endingUrl, { cache: "no-store" }, signal, timers);
      signal.throwIfAborted();
      if (ending?.ok === true) {
        const answer = await openRejoinResponse(channel.callKey, channel.id, ending.bytes).catch(() => null);
        if (answer?.attempt === 0) throw new PhoneStartFailedError();
      }
    }
    await new Promise<void>((resolve, reject) => {
      const abort = (): void => {
        timers.clearTimeout(timer);
        reject(signal.reason as Error);
      };
      const timer = timers.setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, COMMIT_POLL_MS);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
}

/** Why a command fails on a page that holds no call: its offer was never accepted. */
const NOT_ON_CALL_MESSAGE = "This phone is not on the call.";

/**
 * A {@link MailboxConnection} over the call channel the exchange is still obtaining. A failed
 * exchange already says why; without a channel the connection reads nothing, and a command
 * settles `failed`. Stopping it before the exchange ends gives it no channel either.
 */
/** The page's optional continuity owner follows the authenticated call channel. */
export interface PhoneContinuation {
  readonly joined: (call: CallRoutes) => void;
  readonly connection: (call: CallRoutes, follower: BridgeFollower, fetchFn?: typeof fetch) => MailboxConnection;
}

export function callConnection(call: Promise<CallRoutes | null>, follower: BridgeFollower, fetchFn?: typeof fetch, continuation?: PhoneContinuation): CallBridgeLink {
  let stopped = false;
  let abandon: () => void = () => undefined;
  const abandoned = new Promise<null>((resolve) => {
    abandon = () => {
      resolve(null);
    };
  });
  const connection = Promise.race([call, abandoned]).then((channel) =>
    channel === null ? null : continuation?.connection(channel, follower, fetchFn) ??
      new MailboxConnection({ call: channel, ...follower, ...optional({ fetchFn }) }),
  );
  return {
    start: () => {
      void connection.then((c) => {
        if (!stopped) c?.start();
      });
    },
    stop: () => {
      stopped = true;
      abandon();
      void connection.then((c) => {
        c?.stop();
      });
    },
    finish: async () => {
      const c = await connection;
      if (stopped || c === null) return null;
      return c.finish();
    },
    send: async (name, args) => {
      const c = await connection;
      if (c === null) return { ok: false, reason: "failed", message: NOT_ON_CALL_MESSAGE };
      return c.send(name, args);
    },
  };
}

/** The user name sealed in the page copy, or null when there is none or it does not open. */
async function openPageCaller(ticket: LinkTicket, sealedCaller: string | null): Promise<string | null> {
  if (sealedCaller === null) return null;
  try {
    return await openCaller(ticket, sealedCaller);
  } catch {
    return null;
  }
}

async function openPageRoutes(ticket: LinkTicket, sealedRoutes: string | null): Promise<MailboxLink> {
  if (sealedRoutes === null) throw new LinkUnreadableError();
  try {
    return await openRoutes(ticket, sealedRoutes);
  } catch (err) {
    throw new LinkUnreadableError(err);
  }
}

/**
 * Transport for a page served for a remote link that arrived without one (see
 * {@link LinkSpentError}): it has no bridge, and its exchange refuses at once.
 */
export function spentLinkTransport(clientId: string = newClientId()): Transport {
  return {
    mode: "mailbox",
    clientId,
    userName: null,
    exchange: () => Promise.reject(new LinkSpentError()),
    bridge: null,
    callBridge: null,
  };
}
