/**
 * The phone side of a remote call's SDP exchange, carried through the S3 mailbox named by a
 * remote link.
 *
 * The page seals `{ sdp, clientId, user? }` under the link's key (AAD bound to the offer role) and PUTs
 * it to the presigned offer URL, then polls the presigned answer URL until the laptop has sealed
 * its answer there. The storage layer only ever sees ciphertext. The laptop answers either with
 * OpenAI's SDP or with a busy refusal; anything that does not open under the link's key for the
 * answer role is rejected rather than trusted. A link is one-shot on the page too: once its offer
 * has been uploaded, the exchange refuses to upload another. The failures a person can act on
 * carry the spec's wording as their message, so the page can show `err.message` as-is. During the
 * call the transport also watches the bridge's sealed status (`mailbox-status.ts`) and writes the
 * phone's own controls back (`mailbox-control.ts`). The `user` in the offer is the call's user
 * name sealed into the page copy when the link was minted (see `CALLER_META_NAME`), so the phone's
 * call addresses the same person as the laptop page that minted it.
 */
import type { z } from "zod";
import { open, seal } from "../mailbox/crypto.js";
import {
  ANSWER_SCHEMA,
  answerAad,
  offerAad,
  openCaller,
  openRoutes,
  type LinkTicket,
  type MailboxLink,
} from "../mailbox/link.js";
import { controlReporter, type MuteReporter } from "./mailbox-control.js";
import { watchBridgeStatus } from "./mailbox-status.js";
import { newClientId, type SdpExchange, type Transport } from "./transport-types.js";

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

/** The laptop answered with a refusal because another phone already holds the call. */
export class LaptopBusyError extends Error {
  constructor() {
    super("Another phone already has this call.");
    this.name = "LaptopBusyError";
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
 * Builds the {@link SdpExchange} for `link`, whose offers name the call's user `userName` (null:
 * none). A 403 on the offer PUT is {@link LinkExpiredError};
 * any other refused PUT fails with its status. While waiting, a 404 or 403 on the answer GET means
 * "not there yet" (S3 answers 403 for a missing object when the signer may not list the bucket),
 * as does a network error; any other status fails. A busy refusal is {@link LaptopBusyError}, and
 * no answer within {@link ANSWER_WAIT_MS} of the upload is {@link NoAnswerError}, which also cuts
 * off a GET that has stalled. An answer that does not open or is not an answer is
 * {@link AnswerUnreadableError}. Aborting the caller's signal stops the PUT or the poll at once and
 * rejects with the signal's reason.
 *
 * The returned exchange is one-shot: once it has sent the offer PUT, every later call rejects with
 * {@link LinkSpentError} without touching the network. A second offer to the same mailbox would go
 * unread (the laptop answers one offer per mailbox), and the answer the page then found would be
 * the first offer's, which cannot fit the second connection.
 */
export function mailboxExchange(
  link: MailboxLink,
  userName: string | null,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
  timers: PollTimers = globalThis,
): SdpExchange {
  /** Set just before the offer PUT goes out; from then on the link is spent for this page. */
  let offerSent = false;
  return async (sdp, clientId, signal) => {
    signal.throwIfAborted();
    const plaintext = userName === null ? { sdp, clientId } : { sdp, clientId, user: userName };
    const offer = await seal(link.key, offerAad(link.id), JSON.stringify(plaintext));
    signal.throwIfAborted();
    // Checked after the seal so two attempts started together cannot both send an offer.
    if (offerSent) throw new LinkSpentError();
    offerSent = true;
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
          if ("error" in answer) throw new LaptopBusyError();
          return { sdp: answer.sdp };
        }
        if (res !== null && res.status !== 404 && res.status !== 403) {
          throw new Error(`Fetching the call answer failed (${String(res.status)}).`);
        }
        await sleep(ANSWER_POLL_MS, wait.signal, timers);
      }
    } finally {
      timers.clearTimeout(deadline);
      signal.removeEventListener("abort", forward);
    }
  };
}

/** Opens and validates a sealed answer body; anything unusable is {@link AnswerUnreadableError}. */
async function readAnswer(link: MailboxLink, body: Uint8Array): Promise<z.infer<typeof ANSWER_SCHEMA>> {
  try {
    return ANSWER_SCHEMA.parse(JSON.parse(await open(link.key, answerAad(link.id), body)));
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
 */
export function mailboxTransport(
  ticket: LinkTicket,
  seals: PageSeals,
  clientId: string = newClientId(),
  fetchFn?: typeof fetch,
): Transport {
  let routes: Promise<MailboxLink> | null = null;
  const link = (): Promise<MailboxLink> => (routes ??= openPageRoutes(ticket, seals.routes));
  let inner: Promise<SdpExchange> | null = null;
  const exchange: SdpExchange = async (sdp, cid, signal) => {
    inner ??= Promise.all([link(), openPageCaller(ticket, seals.caller)]).then(([opened, userName]) =>
      mailboxExchange(opened, userName, fetchFn),
    );
    return (await inner)(sdp, cid, signal);
  };
  // Unreadable routes already fail the exchange, which says so; the watch then has nothing to read.
  const watchBridge: Transport["watchBridge"] = (onReading, signal) => {
    link().then(
      (opened) => {
        watchBridgeStatus(opened, onReading, signal, fetchFn);
      },
      () => undefined,
    );
  };
  let reporter: Promise<MuteReporter | null> | null = null;
  const reportMute: Transport["reportMute"] = (muted) => {
    reporter ??= link().then(
      (opened) => controlReporter(opened, fetchFn),
      () => null,
    );
    void reporter.then((report) => report?.(muted));
  };
  return { mode: "mailbox", clientId, userName: null, exchange, fetch: null, eventsUrl: null, watchBridge, reportMute };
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
    fetch: null,
    eventsUrl: null,
    watchBridge: null,
    reportMute: null,
  };
}
