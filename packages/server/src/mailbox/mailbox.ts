/**
 * Laptop side of the S3 dead-drop mailbox.
 *
 * {@link MailboxService} mints one disposable pairing link at a time: it presigns the URLs the phone
 * needs, uploads a copy of the companion page carrying the offer and answer URLs sealed inside it
 * into a fresh `calls/<id>/` prefix, and polls for the phone's sealed offer. When a valid offer
 * arrives it moves any laptop call over (the laptop page is told and its session closed), opens
 * the OpenAI session itself (via `answerOffer`) and drops the sealed SDP answer back; a phone that
 * finds another phone already on the call gets a sealed busy refusal. Each mailbox answers at
 * most one offer; the poll stops once it has answered, or one poll interval after its URLs
 * expire (so an offer uploaded in the URLs' last second is still read).
 *
 * Storage is reached only through {@link MailboxStore}, and every body it carries is sealed with the
 * key that travels in the link fragment, so the bucket never sees plaintext.
 */
import type { MailboxStatus } from "../core/contracts.js";
import { newKey, newMailboxId, open, seal } from "./crypto.js";
import { LINK_VERSION, OFFER_SCHEMA, answerAad, embedRoutes, encodeLink, offerAad, sealRoutes } from "./link.js";
import { ObjectTooLargeError, type MailboxStore } from "./s3-store.js";

/** Lifetime of a minted link's presigned URLs, unless the signing credential expires sooner. */
export const MAILBOX_URL_TTL_MS = 15 * 60_000;

/** How often the laptop checks the mailbox for the phone's sealed offer. */
export const OFFER_POLL_MS = 1000;

/**
 * Largest offer object the laptop will read. A sealed offer is a few KB of SDP; anything bigger is
 * not one, and the cap stops a leaked offer PUT URL from making the laptop download a huge body on
 * every poll.
 */
export const MAX_OFFER_BYTES = 64 * 1024;

/** Collaborators and hooks the mailbox service needs from the bridge. */
export interface MailboxServiceOptions {
  /** Where mailbox objects live and how URLs to them are presigned. */
  readonly store: MailboxStore;
  /** Bytes of the companion page uploaded into each new mailbox. */
  readonly pageHtml: () => Promise<Uint8Array>;
  /** Opens the voice session for the phone's SDP offer and resolves to the SDP answer. */
  readonly answerOffer: (sdp: string, clientId: string) => Promise<string>;
  /**
   * Who holds the live call. A laptop call is handed to the phone whose offer arrives
   * ({@link handOver}); a call a phone already holds is never taken over, so minting is refused
   * and a second phone is answered busy.
   */
  readonly liveCall: () => LiveCall;
  /**
   * Ends the laptop's call so a phone can take it over, telling the laptop page the call moved.
   * Resolves once the laptop's session is closed.
   */
  readonly handOver: () => Promise<void>;
  /**
   * Ends the live session `answerOffer` just opened. Called only when the sealed answer could not
   * be delivered: the phone never learns the SDP, so the session would otherwise stay up, billed and
   * blocking every later call, with nobody on the other end.
   */
  readonly abortCall: () => Promise<void>;
  /** Called whenever {@link MailboxService.status} may have changed. */
  readonly onChanged?: () => void;
  /** Diagnostic sink; silent when omitted. */
  readonly log?: (level: "info" | "warn" | "error", message: string) => void;
  /** Wall clock in ms; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** A freshly minted pairing link and when its presigned URLs stop working. */
export interface MintedLink {
  /** Mailbox identifier, also the `calls/<id>/` object prefix. */
  readonly id: string;
  /** Shareable URL: the presigned page plus the `#m=` fragment carrying the mailbox id and key. */
  readonly link: string;
  /** ISO-8601 instant at which the link's URLs expire and the poll stops. */
  readonly expiresAt: string;
}

/** Who holds the bridge's live call, if anyone. */
export type LiveCall = "none" | "laptop" | "phone";

/** Thrown by {@link MailboxService.mint} because a phone already holds the call; a second phone cannot join. */
export class MailboxBusyError extends Error {
  constructor() {
    super("A phone already holds the call; cannot mint a mailbox link");
    this.name = "MailboxBusyError";
  }
}

/** Object key of a mailbox's companion page. */
function pageKey(id: string): string {
  return `calls/${id}/index.html`;
}

/** Object key the phone writes its sealed offer to. */
function offerKey(id: string): string {
  return `calls/${id}/offer`;
}

/** Object key the laptop writes its sealed answer to. */
function answerKey(id: string): string {
  return `calls/${id}/answer`;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** One minted mailbox while it waits for an offer; discarded once answered, expired or replaced. */
interface PendingMailbox {
  readonly id: string;
  readonly key: Uint8Array;
  readonly link: string;
  readonly expiresAt: string;
  poll: ReturnType<typeof setInterval> | undefined;
  expiry: ReturnType<typeof setTimeout> | undefined;
  /** True while a tick is reading or answering, so slow storage never overlaps ticks. */
  inFlight: boolean;
  /** Set once the mailbox stops waiting; late tick results are then discarded. */
  closed: boolean;
  /** Whether a read failure was already logged, so a persistent 403 logs once rather than every tick. */
  warnedRead: boolean;
  /** Whether an unusable offer was already logged, so a lingering bad object logs once. */
  warnedOffer: boolean;
}

/**
 * Whether `p` stopped waiting. A function rather than a property read so checks made after an
 * `await` are not narrowed away by the type checker: the mailbox may be closed while a tick awaits.
 */
function isClosed(p: PendingMailbox): boolean {
  return p.closed;
}

/**
 * Mints disposable mailbox links and answers the single sealed offer each one receives.
 * At most one mailbox is pending at a time; minting again replaces it.
 */
export class MailboxService {
  readonly #opts: MailboxServiceOptions;
  readonly #now: () => number;
  #pending: PendingMailbox | null = null;
  #remoteLive = false;
  /** Incremented per mint so a mint overtaken by a newer one does not install itself. */
  #generation = 0;

  constructor(opts: MailboxServiceOptions) {
    this.#opts = opts;
    this.#now = opts.now ?? Date.now;
  }

  /**
   * Creates a new mailbox, replacing any pending one, and starts polling it for an offer.
   * Rejects with {@link MailboxBusyError} while a phone holds the call, and with an Error when the AWS
   * credential has already expired (the presigned URLs would be dead on arrival).
   */
  async mint(): Promise<MintedLink> {
    if (this.#opts.liveCall() === "phone") throw new MailboxBusyError();
    const generation = ++this.#generation;
    this.#close(this.#pending);

    const { store } = this.#opts;
    const ttlMs = await this.#effectiveTtl();
    const id = newMailboxId();
    const key = newKey();
    const ticket = { v: LINK_VERSION, id, key } as const;
    // Presigning needs no object to exist, so the URLs come first: this mailbox's copy of the page
    // carries the offer and answer URLs sealed inside it, which keeps the link itself short.
    const [pageUrl, offerPutUrl, answerGetUrl] = await Promise.all([
      store.presign("GET", pageKey(id), ttlMs),
      store.presign("PUT", offerKey(id), ttlMs, "application/octet-stream"),
      store.presign("GET", answerKey(id), ttlMs),
    ]);
    const sealedRoutes = await sealRoutes(ticket, { offerPutUrl, answerGetUrl });
    const page = embedRoutes(new TextDecoder().decode(await this.#opts.pageHtml()), sealedRoutes);
    await store.putObject(pageKey(id), new TextEncoder().encode(page), "text/html; charset=utf-8");
    if (generation !== this.#generation) {
      throw new Error("Mailbox mint was superseded by a newer mint");
    }

    const link = encodeLink(pageUrl, ticket);
    const expiresAt = new Date(this.#now() + ttlMs).toISOString();
    const pending: PendingMailbox = {
      id,
      key,
      link,
      expiresAt,
      poll: undefined,
      expiry: undefined,
      inFlight: false,
      closed: false,
      warnedRead: false,
      warnedOffer: false,
    };
    pending.poll = setInterval(() => void this.#tick(pending), OFFER_POLL_MS);
    pending.poll.unref();
    // One poll past the URLs' expiry: an offer PUT in their last second lands after the final
    // in-TTL tick, and the phone would otherwise wait a minute for an answer that never comes.
    pending.expiry = setTimeout(() => {
      this.#log("info", `Mailbox ${id} expired without an offer`);
      this.#close(pending);
    }, ttlMs + OFFER_POLL_MS);
    pending.expiry.unref();
    this.#pending = pending;
    this.#changed();
    return { id, link, expiresAt };
  }

  /** Current pending link (if any) and whether a mailbox-answered call is live. */
  status(): MailboxStatus {
    const p = this.#pending;
    return {
      pending: p ? { id: p.id, link: p.link, expiresAt: p.expiresAt } : null,
      remoteLive: this.#remoteLive,
    };
  }

  /** Tells the service the call it answered has ended, clearing `remoteLive`. */
  noteCallEnded(): void {
    if (!this.#remoteLive) return;
    this.#remoteLive = false;
    this.#changed();
  }

  /** Cancels any pending mailbox and its timers; used at server shutdown. */
  stop(): void {
    this.#generation++;
    this.#close(this.#pending);
  }

  /** URL lifetime: the standard TTL, cut short to the signing credential's remaining life. */
  async #effectiveTtl(): Promise<number> {
    const expiry = await this.#opts.store.credentialExpiry();
    if (!expiry) return MAILBOX_URL_TTL_MS;
    const remaining = expiry.getTime() - this.#now();
    if (remaining <= 0) {
      throw new Error(`The AWS credential has expired (at ${expiry.toISOString()}); refresh it to mint a link`);
    }
    if (remaining < MAILBOX_URL_TTL_MS) {
      this.#log(
        "warn",
        `AWS credential expires at ${expiry.toISOString()}; mailbox link lifetime shortened to ${String(Math.floor(remaining / 1000))}s`,
      );
      return remaining;
    }
    return MAILBOX_URL_TTL_MS;
  }

  /** One poll: read the offer object and, if it holds a valid sealed offer, answer it. */
  async #tick(p: PendingMailbox): Promise<void> {
    if (p.closed || p.inFlight) return;
    p.inFlight = true;
    try {
      let body: Uint8Array | null;
      try {
        body = await this.#opts.store.getObject(offerKey(p.id), MAX_OFFER_BYTES);
      } catch (err) {
        if (err instanceof ObjectTooLargeError) {
          this.#warnOffer(p, `it is larger than ${String(MAX_OFFER_BYTES)} bytes`);
          return;
        }
        // S3 answers 403 rather than 404 for a missing key without s3:ListBucket; keep polling.
        if (!p.warnedRead) {
          p.warnedRead = true;
          this.#log("warn", `Mailbox ${p.id}: reading the offer failed: ${describeError(err)}`);
        }
        return;
      }
      if (body === null || isClosed(p)) return;

      const offer = await this.#readOffer(p, body);
      if (!offer || isClosed(p)) return;

      // The mailbox is consumed by this offer: stop polling before the (slow) answer.
      this.#close(p);
      await this.#answer(p, offer.sdp, offer.clientId);
    } finally {
      p.inFlight = false;
    }
  }

  /** Opens and validates an offer body; logs (once per mailbox) and returns null when unusable. */
  async #readOffer(p: PendingMailbox, body: Uint8Array): Promise<{ sdp: string; clientId: string } | null> {
    let reason: string;
    try {
      const parsed = OFFER_SCHEMA.safeParse(JSON.parse(await open(p.key, offerAad(p.id), body)));
      if (parsed.success) return parsed.data;
      reason = "it does not match the offer schema";
    } catch (err) {
      reason = `it could not be opened: ${describeError(err)}`;
    }
    this.#warnOffer(p, reason);
    return null;
  }

  /** Logs, once per mailbox, why the object in the offer slot is not a usable offer. */
  #warnOffer(p: PendingMailbox, reason: string): void {
    if (p.warnedOffer) return;
    p.warnedOffer = true;
    this.#log("warn", `Mailbox ${p.id}: ignoring offer because ${reason}`);
  }

  /**
   * Seals and uploads the answer: busy when a phone already holds the call, otherwise the
   * session's SDP. A laptop call is handed over first, so the call moves to the phone.
   */
  async #answer(p: PendingMailbox, sdp: string, clientId: string): Promise<void> {
    try {
      if (this.#opts.liveCall() === "laptop") {
        this.#log("info", `Mailbox ${p.id}: moving the laptop's call to the phone`);
        await this.#opts.handOver();
      }
      // Checked again after the hand-over: a phone may have taken the call meanwhile. A laptop
      // session still closing is fine, since opening the phone's session replaces it.
      if (this.#opts.liveCall() === "phone") {
        await this.#putAnswer(p, { error: "busy" });
        this.#log("info", `Mailbox ${p.id}: answered busy; a phone already holds the call`);
        return;
      }
      const answerSdp = await this.#opts.answerOffer(sdp, clientId);
      // The session is up from here on, whether or not the phone ever receives the answer.
      this.#remoteLive = true;
      try {
        await this.#putAnswer(p, { sdp: answerSdp });
      } catch (err) {
        this.#log("error", `Mailbox ${p.id}: uploading the answer failed; ending the call: ${describeError(err)}`);
        await this.#abortCall(p);
        this.#remoteLive = false;
        return;
      }
      this.#log("info", `Mailbox ${p.id}: answered offer from ${clientId}`);
    } catch (err) {
      this.#log("error", `Mailbox ${p.id}: answering the offer failed: ${describeError(err)}`);
    } finally {
      this.#changed();
    }
  }

  /** Ends the orphaned session through `abortCall`; its failure is logged, never thrown. */
  async #abortCall(p: PendingMailbox): Promise<void> {
    try {
      await this.#opts.abortCall();
    } catch (err) {
      this.#log("error", `Mailbox ${p.id}: ending the unanswered call failed: ${describeError(err)}`);
    }
  }

  async #putAnswer(p: PendingMailbox, answer: { sdp: string } | { error: "busy" }): Promise<void> {
    const body = await seal(p.key, answerAad(p.id), JSON.stringify(answer));
    await this.#opts.store.putObject(answerKey(p.id), body, "application/octet-stream");
  }

  /**
   * Stops a mailbox's timers and, if it is the pending one, clears it and notifies `onChanged` so
   * the UI never keeps showing a link nothing polls any more (e.g. when a re-mint then fails).
   * Idempotent.
   */
  #close(p: PendingMailbox | null): void {
    if (!p) return;
    p.closed = true;
    clearInterval(p.poll);
    clearTimeout(p.expiry);
    if (this.#pending === p) {
      this.#pending = null;
      this.#changed();
    }
  }

  #changed(): void {
    this.#opts.onChanged?.();
  }

  #log(level: "info" | "warn" | "error", message: string): void {
    this.#opts.log?.(level, message);
  }
}
