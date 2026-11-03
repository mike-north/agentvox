/**
 * Laptop side of the S3 dead-drop mailbox.
 *
 * {@link MailboxService} mints one disposable pairing link at a time: it presigns the URLs the phone
 * needs, uploads a copy of the companion page carrying the offer and answer URLs sealed inside it
 * into a fresh `calls/<id>/` prefix, and polls for the phone's sealed offer. When a valid offer
 * arrives it moves any laptop call over (the laptop page is told and its session closed), opens
 * the OpenAI session itself (via `answerOffer`) and drops the sealed answer back, addressed to the
 * offer's `clientId` and attempt, with the SDP sealed under the reply key only that offer carried;
 * a phone that finds another phone already on the call gets a sealed busy refusal. Each mailbox
 * answers one attempt (`ATTEMPTS_PER_LINK`); the poll stops once it has answered, or one poll
 * interval after its URLs expire (so an offer uploaded in the URLs' last second is still read).
 *
 * While a call it answered is up, the service also publishes the bridge's status to the phone:
 * a sealed `{ seq, status }` rewritten to `calls/<id>/status` whenever the status changes and at
 * least every {@link STATUS_HEARTBEAT_MS}, so the phone can light its bridge and session nodes
 * and notice, by `seq` no longer advancing, when the laptop has gone quiet. In the other direction
 * it polls `calls/<id>/control`, where the phone writes its sealed controls (its mute state), and
 * hands each change to the bridge, so the laptop's band follows a mute pressed on the phone.
 *
 * A link minted by a page that names its user carries that name sealed in its page copy; the
 * phone's offer names the user back, and the call it opens addresses them by it.
 *
 * Storage is reached only through {@link MailboxStore}, and every body it carries is sealed with the
 * key that travels in the link fragment, so the bucket never sees plaintext.
 */
import { fromBase64Url, newKey, newMailboxId, open, seal } from "./crypto.js";
import type { EmitInput, EventKind, EventSink } from "../observability/events.js";
import {
  CONTROL_SCHEMA,
  LINK_VERSION,
  OFFER_SCHEMA,
  answerAad,
  controlAad,
  type MailboxAnswer,
  type MailboxOffer,
  embedCaller,
  embedRoutes,
  encodeLink,
  offerAad,
  sealCaller,
  sealClaimantAnswer,
  sealRoutes,
  statusAad,
} from "./link.js";
import { ObjectTooLargeError, type MailboxStore } from "./s3-store.js";
import type { MailboxStatus, ServerStatus, VoiceCallRequest } from "@agtvox/contracts";

/** Lifetime of a minted link's presigned URLs, unless the signing credential expires sooner. */
export const MAILBOX_URL_TTL_MS = 15 * 60_000;

/**
 * Lifetime of the presigned status GET URL, unless the signing credential expires sooner. It
 * outlives the link's other URLs because it is used for the whole call, not only to set it up.
 */
export const STATUS_URL_TTL_MS = 12 * 60 * 60_000;

/**
 * Longest gap between status writes while a phone holds the call. The phone treats a status that
 * stops advancing for a few heartbeats as the laptop having gone away.
 */
export const STATUS_HEARTBEAT_MS = 5000;

/** How often the laptop reads the phone's sealed controls while a phone holds the call. */
export const CONTROL_POLL_MS = 2000;

/** Largest control object the laptop will read: a sealed `{ seq, muted }` is under 100 bytes. */
export const MAX_CONTROL_BYTES = 1024;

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
  /**
   * Opens the voice session for the phone's offer and resolves to the SDP answer. The request's
   * `clientId` is the phone's own id and `userName` the name its offer carried (null: none).
   */
  readonly answerOffer: (call: PhoneCallRequest) => Promise<string>;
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
  /**
   * The bridge's current status, published to the phone while it holds the call. The service
   * drops the `mailbox` field: the phone has no use for a pending link, which is a capability.
   */
  readonly bridgeStatus: () => ServerStatus;
  /** The phone holding the call muted or unmuted its microphone; the bridge records it. */
  readonly phoneMuted: (muted: boolean) => void;
  /** Called whenever {@link MailboxService.status} may have changed. */
  readonly onChanged?: () => void;
  /** Where the service records what happened to each link (`ids.mailbox`); silent when omitted. */
  readonly emit?: EventSink;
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

/** A phone's validated offer, as handed to the bridge: always from a known phone client. */
export type PhoneCallRequest = VoiceCallRequest & { readonly clientId: string };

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

/** Object key the laptop rewrites with its sealed status while a phone holds the call. */
function statusKey(id: string): string {
  return `calls/${id}/status`;
}

/** Object key the phone rewrites with its sealed controls during its call. */
function controlKey(id: string): string {
  return `calls/${id}/control`;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** One minted mailbox while it waits for an offer; discarded once answered, expired or replaced. */
interface PendingMailbox {
  readonly id: string;
  readonly key: Uint8Array;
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

/** The call a mailbox answered, while it is up: where its status goes and how it is sealed. */
interface RemoteCall {
  readonly id: string;
  readonly key: Uint8Array;
  readonly heartbeat: ReturnType<typeof setInterval>;
  readonly controlPoll: ReturnType<typeof setInterval>;
  /** `seq` of the last phone control acted on; an object with no higher `seq` is ignored. */
  controlSeq: number;
  /** True while a control read is in flight, so slow storage never overlaps reads. */
  readingControl: boolean;
  /** Whether an unusable control object was already logged, so it logs once per call. */
  warnedControl: boolean;
  /** Sequence number of the last status written; the phone watches it advance. */
  seq: number;
  /** True while a status write is in flight, so writes never overlap. */
  writing: boolean;
  /** Set when the status changed during a write; the newest status is written right after. */
  dirty: boolean;
  /** Whether a write failure was already logged, so a persistent failure logs once. */
  warnedWrite: boolean;
  /** Set once the call ended; later writes are skipped. */
  ended: boolean;
}

/**
 * Whether `p` stopped waiting. A function rather than a property read so checks made after an
 * `await` are not narrowed away by the type checker: the mailbox may be closed while a tick awaits.
 */
function isClosed(p: PendingMailbox): boolean {
  return p.closed;
}

/** Whether `remote`'s call ended; a function so checks after an `await` are not narrowed away. */
function hasEnded(remote: RemoteCall): boolean {
  return remote.ended;
}

/** Whether `remote`'s status changed during a write; a function for the same reason. */
function isDirty(remote: RemoteCall): boolean {
  return remote.dirty;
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
  /** The answered call whose status the phone reads; null when no phone holds the call. */
  #remote: RemoteCall | null = null;
  /** Incremented per mint so a mint overtaken by a newer one does not install itself. */
  #generation = 0;
  /** Set by {@link stop}; an answer still in flight then publishes nothing. */
  #stopped = false;

  constructor(opts: MailboxServiceOptions) {
    this.#opts = opts;
    this.#now = opts.now ?? Date.now;
  }

  /**
   * Creates a new mailbox, replacing any pending one, and starts polling it for an offer. When
   * `userName` is given (the minting page's user), the page copy carries it sealed, so the phone's
   * call addresses the same person. Rejects with {@link MailboxBusyError} while a phone holds the call, and with an Error when the AWS
   * credential has already expired (the presigned URLs would be dead on arrival).
   */
  async mint(userName: string | null = null): Promise<MintedLink> {
    if (this.#opts.liveCall() === "phone") throw new MailboxBusyError();
    const generation = ++this.#generation;
    this.#close(this.#pending);

    const { store } = this.#opts;
    const ttlMs = await this.#effectiveTtl();
    const statusTtlMs = await this.#statusTtl();
    const id = newMailboxId();
    const key = newKey();
    const ticket = { v: LINK_VERSION, id, key } as const;
    // Presigning needs no object to exist, so the URLs come first: this mailbox's copy of the page
    // carries the offer and answer URLs sealed inside it, which keeps the link itself short.
    const [pageUrl, offerPutUrl, answerGetUrl, statusGetUrl, controlPutUrl] = await Promise.all([
      store.presign("GET", pageKey(id), ttlMs),
      store.presign("PUT", offerKey(id), ttlMs, "application/octet-stream"),
      store.presign("GET", answerKey(id), ttlMs),
      store.presign("GET", statusKey(id), statusTtlMs),
      store.presign("PUT", controlKey(id), statusTtlMs, "application/octet-stream"),
    ]);
    const sealedRoutes = await sealRoutes(ticket, { offerPutUrl, answerGetUrl, statusGetUrl, controlPutUrl });
    const withRoutes = embedRoutes(new TextDecoder().decode(await this.#opts.pageHtml()), sealedRoutes);
    const page = userName === null ? withRoutes : embedCaller(withRoutes, await sealCaller(ticket, userName));
    await store.putObject(pageKey(id), new TextEncoder().encode(page), "text/html; charset=utf-8");
    if (generation !== this.#generation) {
      throw new Error("Mailbox mint was superseded by a newer mint");
    }

    const link = encodeLink(pageUrl, ticket);
    const expiresAt = new Date(this.#now() + ttlMs).toISOString();
    const pending: PendingMailbox = {
      id,
      key,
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
      this.#emit({ level: "info", kind: "mailbox.expired", msg: "expired without an offer", ids: { mailbox: id }, data: {} });
      this.#close(pending);
    }, ttlMs + OFFER_POLL_MS);
    pending.expiry.unref();
    this.#pending = pending;
    this.#changed();
    return { id, link, expiresAt };
  }

  /**
   * The pending link's id and expiry (if one is pending) and whether a mailbox-answered call is
   * live. Never the link: its fragment is the key, and only the minting surface receives it.
   */
  status(): MailboxStatus {
    const p = this.#pending;
    return {
      pending: p ? { id: p.id, expiresAt: p.expiresAt } : null,
      remoteLive: this.#remoteLive,
    };
  }

  /** Tells the service the call it answered has ended, clearing `remoteLive` and its status. */
  noteCallEnded(): void {
    this.#endRemote();
    if (!this.#remoteLive) return;
    this.#remoteLive = false;
    this.#changed();
  }

  /** Tells the service the bridge's status changed; a phone holding the call is sent it. */
  noteStatusChanged(): void {
    if (this.#remote !== null) void this.#writeStatus(this.#remote);
  }

  /** Cancels any pending mailbox, status publishing and their timers; used at server shutdown. */
  stop(): void {
    this.#stopped = true;
    this.#generation++;
    this.#close(this.#pending);
    this.#endRemote();
  }

  /**
   * Starts publishing status for the call mailbox `p` just answered, beginning now. Skipped when
   * the call already ended or the service stopped while the answer was being delivered.
   */
  #startRemote(p: PendingMailbox): void {
    if (this.#stopped || !this.#remoteLive) return;
    this.#endRemote();
    const remote: RemoteCall = {
      id: p.id,
      key: p.key,
      heartbeat: setInterval(() => void this.#writeStatus(remote), STATUS_HEARTBEAT_MS),
      controlPoll: setInterval(() => void this.#readControl(remote), CONTROL_POLL_MS),
      controlSeq: 0,
      readingControl: false,
      warnedControl: false,
      seq: 0,
      writing: false,
      dirty: false,
      warnedWrite: false,
      ended: false,
    };
    remote.heartbeat.unref();
    remote.controlPoll.unref();
    this.#remote = remote;
    void this.#writeStatus(remote);
  }

  #endRemote(): void {
    const remote = this.#remote;
    if (remote === null) return;
    remote.ended = true;
    clearInterval(remote.heartbeat);
    clearInterval(remote.controlPoll);
    this.#remote = null;
  }

  /**
   * Seals and writes the newest status with the next `seq`. A change arriving mid-write is
   * written once that write settles, so the phone ends up with the latest status. Failures are
   * logged once per call and never thrown: the next change or heartbeat tries again.
   */
  async #writeStatus(remote: RemoteCall): Promise<void> {
    if (remote.ended) return;
    if (remote.writing) {
      remote.dirty = true;
      return;
    }
    remote.writing = true;
    try {
      do {
        remote.dirty = false;
        remote.seq += 1;
        const status: ServerStatus = { ...this.#opts.bridgeStatus(), mailbox: null };
        const body = await seal(remote.key, statusAad(remote.id), JSON.stringify({ seq: remote.seq, status }));
        if (hasEnded(remote)) return;
        try {
          await this.#opts.store.putObject(statusKey(remote.id), body, "application/octet-stream");
        } catch (err) {
          if (!remote.warnedWrite) {
            remote.warnedWrite = true;
            const error = describeError(err);
            this.#emit({
              level: "warn",
              kind: "mailbox.status-write-failed",
              msg: `publishing status to the phone failed: ${error}`,
              ids: { mailbox: remote.id },
              data: { error },
            });
          }
          return;
        }
      } while (isDirty(remote) && !hasEnded(remote));
    } finally {
      remote.writing = false;
    }
  }

  /**
   * Reads the phone's sealed controls and hands a mute change with a higher `seq` to the bridge.
   * A missing object (403/404), a read error or an unusable body is no news; an unusable body is
   * logged once per call.
   */
  async #readControl(remote: RemoteCall): Promise<void> {
    if (remote.ended || remote.readingControl) return;
    remote.readingControl = true;
    try {
      let body: Uint8Array | null;
      try {
        body = await this.#opts.store.getObject(controlKey(remote.id), MAX_CONTROL_BYTES);
      } catch {
        return;
      }
      if (body === null || hasEnded(remote)) return;
      let control: { seq: number; muted: boolean };
      try {
        control = CONTROL_SCHEMA.parse(JSON.parse(await open(remote.key, controlAad(remote.id), body)));
      } catch (err) {
        if (!remote.warnedControl) {
          remote.warnedControl = true;
          const error = describeError(err);
          this.#emit({
            level: "warn",
            kind: "mailbox.controls-ignored",
            msg: `ignoring the phone's controls: ${error}`,
            ids: { mailbox: remote.id },
            data: { error },
          });
        }
        return;
      }
      if (hasEnded(remote) || control.seq <= remote.controlSeq) return;
      remote.controlSeq = control.seq;
      this.#opts.phoneMuted(control.muted);
    } finally {
      remote.readingControl = false;
    }
  }

  /** Status URL lifetime: {@link STATUS_URL_TTL_MS}, cut short to the signing credential's life. */
  async #statusTtl(): Promise<number> {
    const expiry = await this.#opts.store.credentialExpiry();
    if (!expiry) return STATUS_URL_TTL_MS;
    return Math.max(1, Math.min(STATUS_URL_TTL_MS, expiry.getTime() - this.#now()));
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
      const lifetimeS = Math.floor(remaining / 1000);
      this.#emit({
        level: "warn",
        kind: "mailbox.link-shortened",
        msg: `AWS credential expires at ${expiry.toISOString()}; mailbox link lifetime shortened to ${String(lifetimeS)}s`,
        data: { credentialExpiresAt: expiry.toISOString(), lifetimeS },
      });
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
          const error = describeError(err);
          this.#emit({
            level: "warn",
            kind: "mailbox.offer-read-failed",
            msg: `reading the offer failed: ${error}`,
            ids: { mailbox: p.id },
            data: { error },
          });
        }
        return;
      }
      if (body === null || isClosed(p)) return;

      const offer = await this.#readOffer(p, body);
      if (!offer || isClosed(p)) return;

      // A link accepts one attempt (ATTEMPTS_PER_LINK): this offer consumes it, so polling stops
      // before the (slow) answer, and no later attempt is ever read or answered.
      this.#close(p);
      await this.#answer(p, offer);
    } finally {
      p.inFlight = false;
    }
  }

  /** Opens and validates an offer body; logs (once per mailbox) and returns null when unusable. */
  async #readOffer(p: PendingMailbox, body: Uint8Array): Promise<MailboxOffer | null> {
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
    this.#emit({
      level: "warn",
      kind: "mailbox.offer-ignored",
      msg: `ignoring offer because ${reason}`,
      ids: { mailbox: p.id },
      data: { reason },
    });
  }

  /**
   * Seals and uploads the answer: busy when a phone already holds the call, otherwise the
   * session's SDP. A laptop call is handed over first, so the call moves to the phone.
   */
  async #answer(p: PendingMailbox, offer: MailboxOffer): Promise<void> {
    const call: PhoneCallRequest = { sdpOffer: offer.sdp, clientId: offer.clientId, userName: offer.user ?? null };
    const replyKey = fromBase64Url(offer.replyKey);
    try {
      if (this.#opts.liveCall() === "laptop") {
        this.#emit({
          level: "info",
          kind: "mailbox.handing-over",
          msg: "moving the laptop's call to the phone",
          ids: { mailbox: p.id },
          data: {},
        });
        await this.#opts.handOver();
      }
      // Checked again after the hand-over: a phone may have taken the call meanwhile. A laptop
      // session still closing is fine, since opening the phone's session replaces it.
      if (this.#opts.liveCall() === "phone") {
        await this.#putAnswer(p, { attempt: offer.attempt, to: offer.clientId, outcome: { refused: "busy" } });
        this.#emit({
          level: "info",
          kind: "mailbox.answered-busy",
          msg: "answered busy; a phone already holds the call",
          ids: { mailbox: p.id },
          data: {},
        });
        return;
      }
      const answerSdp = await this.#opts.answerOffer(call);
      // The session is up from here on, whether or not the phone ever receives the answer.
      this.#remoteLive = true;
      try {
        const accepted = await sealClaimantAnswer(replyKey, p.id, offer.attempt, { sdp: answerSdp });
        await this.#putAnswer(p, { attempt: offer.attempt, to: offer.clientId, outcome: { accepted } });
      } catch (err) {
        const error = describeError(err);
        this.#emit({
          level: "error",
          kind: "mailbox.answer-upload-failed",
          msg: `uploading the answer failed; ending the call: ${error}`,
          ids: { mailbox: p.id },
          data: { error },
        });
        await this.#abortCall(p);
        this.#remoteLive = false;
        return;
      }
      this.#emit({
        level: "info",
        kind: "mailbox.answered",
        msg: `answered offer from ${call.clientId}`,
        ids: { mailbox: p.id, surface: call.clientId },
        data: {},
      });
      this.#startRemote(p);
    } catch (err) {
      const error = describeError(err);
      this.#emit({
        level: "error",
        kind: "mailbox.answer-failed",
        msg: `answering the offer failed: ${error}`,
        ids: { mailbox: p.id },
        data: { error },
      });
    } finally {
      this.#changed();
    }
  }

  /** Ends the orphaned session through `abortCall`; its failure is logged, never thrown. */
  async #abortCall(p: PendingMailbox): Promise<void> {
    try {
      await this.#opts.abortCall();
    } catch (err) {
      const error = describeError(err);
      this.#emit({
        level: "error",
        kind: "mailbox.abort-failed",
        msg: `ending the unanswered call failed: ${error}`,
        ids: { mailbox: p.id },
        data: { error },
      });
    }
  }

  /** Seals the outer answer under the link key; any secret in it is already sealed to the phone that asked. */
  async #putAnswer(p: PendingMailbox, answer: MailboxAnswer): Promise<void> {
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

  #emit<K extends EventKind>(event: Omit<EmitInput<K>, "src">): void {
    this.#opts.emit?.({ ...event, src: "mailbox" });
  }
}
