/**
 * The phone side of a remote call's SDP exchange, carried through the S3 mailbox named by a
 * remote link.
 *
 * The page seals `{ sdp, clientId }` under the link's key (AAD bound to the offer role) and PUTs
 * it to the presigned offer URL, then polls the presigned answer URL until the laptop has sealed
 * its answer there. The storage layer only ever sees ciphertext. The laptop answers either with
 * OpenAI's SDP or with a busy refusal; anything that does not open under the link's key for the
 * answer role is rejected rather than trusted. The failures a person can act on carry the
 * spec's wording as their message, so the page can show `err.message` as-is.
 */
import { open, seal } from "../mailbox/crypto.js";
import { ANSWER_SCHEMA, answerAad, offerAad, type MailboxLink } from "../mailbox/link.js";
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
 * A page served for a remote link but loaded without one: the fragment was stripped when the
 * page first used it (so this is a reload), or the link was mangled. There is nothing to call.
 */
export class LinkSpentError extends Error {
  constructor() {
    super("This link has been used or has expired; ask the laptop for a fresh one.");
    this.name = "LinkSpentError";
  }
}

/** The laptop answered with a refusal because another call became live after it minted the link. */
export class LaptopBusyError extends Error {
  constructor() {
    super("The laptop is on another call.");
    this.name = "LaptopBusyError";
  }
}

/**
 * Timer functions the poll uses; injectable for tests. Called as methods, so the default
 * (`globalThis`) keeps the receiver browsers require.
 */
export type PollTimers = Pick<typeof globalThis, "setTimeout" | "clearTimeout">;

/**
 * Builds the {@link SdpExchange} for `link`. A 403 on the offer PUT is {@link LinkExpiredError};
 * any other refused PUT fails with its status. While waiting, a 404 or 403 on the answer GET means
 * "not there yet" (S3 answers 403 for a missing object when the signer may not list the bucket),
 * as does a network error; any other status fails. A busy refusal is {@link LaptopBusyError}, and
 * no answer within {@link ANSWER_WAIT_MS} of the upload is {@link NoAnswerError}, which also cuts
 * off a GET that has stalled. Aborting the caller's signal stops the PUT or the poll at once and
 * rejects with the signal's reason.
 */
export function mailboxExchange(
  link: MailboxLink,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
  timers: PollTimers = globalThis,
): SdpExchange {
  return async (sdp, clientId, signal) => {
    signal.throwIfAborted();
    const offer = await seal(link.key, offerAad(link.id), JSON.stringify({ sdp, clientId }));
    signal.throwIfAborted();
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
          const plaintext = await open(link.key, answerAad(link.id), new Uint8Array(await res.arrayBuffer()));
          const answer = ANSWER_SCHEMA.parse(JSON.parse(plaintext));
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

/** Transport for a page opened from a remote link: the mailbox is its only channel to the laptop. */
export function mailboxTransport(link: MailboxLink, clientId: string = newClientId()): Transport {
  return { mode: "mailbox", clientId, exchange: mailboxExchange(link), fetch: null, eventsUrl: null };
}

/**
 * Transport for a page served for a remote link that arrived without one (see
 * {@link LinkSpentError}): it has no bridge, and its exchange refuses at once.
 */
export function spentLinkTransport(clientId: string = newClientId()): Transport {
  return {
    mode: "mailbox",
    clientId,
    exchange: () => Promise.reject(new LinkSpentError()),
    fetch: null,
    eventsUrl: null,
  };
}
