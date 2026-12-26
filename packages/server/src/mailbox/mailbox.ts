/**
 * Laptop side of the S3 dead-drop mailbox.
 *
 * {@link MailboxService} mints one disposable pairing link at a time: it presigns the URLs the phone
 * needs, uploads a copy of the companion page carrying the offer and answer URLs sealed inside it
 * into a fresh `calls/<id>/` prefix, and polls for the phone's sealed offer. When a valid offer
 * arrives it reserves the bound session before preparing call URLs. It then moves any laptop
 * call over (the laptop page is told and its session closed), opens the OpenAI session through
 * that reservation and drops the sealed answer back, addressed to the
 * offer's `clientId` and attempt, with the SDP and the call's channel sealed under the reply key
 * only that offer carried; a phone that finds another phone already on the call gets a sealed busy
 * refusal. Each mailbox
 * answers one attempt (`ATTEMPTS_PER_LINK`); explicit ID-targeted cancellation retires an
 * unconsumed link synchronously and writes a sealed mailbox-wide terminal answer. Failed notice
 * publication never restores acceptance and is reported to the control surface. The offer
 * poll stops once it has answered or been cancelled, or one poll interval after its URLs expire (so an offer uploaded in the URLs' last second is still read).
 *
 * While a call it answered is up, the mailbox is the phone's surface transport, over the two
 * call-time objects of `call-objects.ts`. Both belong to the phone whose offer was accepted, not to
 * the link: the service presigns their URLs and mints a fresh call key when it answers, and sends
 * all three only inside the claimant answer, so no other holder of the link can follow or steer the
 * call. The service rewrites the bridge's sealed `{ run, rev, state, acks }` to `calls/<id>/status`
 * whenever the state changes and at least every {@link STATUS_HEARTBEAT_MS}, so the phone follows
 * confirmed state and notices, by the object no longer changing, when the laptop has gone quiet;
 * owed publications after a call ends use its frozen ending, never a later call's shared state;
 * once the call ends it writes the object one last time, keeps it for
 * {@link ENDED_STATUS_KEPT_MS} so the phone can read how its call ended, then erases it, so the
 * call's last state (its session, directory and id) does not outlive the call for the hours its
 * URL stays valid. A service that stops retires status without the normal retention period and waits up to {@link STOP_ERASE_WAIT_MS}
 * for the erasure to land. The offer is erased as soon as it is consumed: it carries the reply key
 * that protects the call's channel, and the link key opens it, so it must not wait in the bucket
 * for anyone who can read the bucket and holds the link. In the other direction it polls `calls/<id>/control` for the phone's sealed
 * desired state `{ seq, muted, call, microphoneLost }`; one that does not open under the call key is ignored and
 * logged without its contents. That object is a statement of facts, never a command: the
 * service compares each newer one with the last it applied and turns the difference into
 * `call.setMuted`, then `call.reportMicrophone`, then `call.hangUp`, dispatched from the phone's own surface identity
 * (`{ host: "phone", role: "remote-media", id: <mailbox id> }`) over the `stored` transport, so
 * the laptop never takes instructions from the bucket. Each applied object is acked with the
 * revision it reached and the dispatcher's answer to every command it gave rise to.
 *
 * A capable phone keeps the mailbox in awaiting-rejoin without a provider session. This service
 * authenticates the one-slot `rejoin` offer and publishes the attempt's result in
 * `rejoin-answer`. The bridge owns media setup and retains the conversation. The claim rotates
 * only at media commit. Status carries refreshed signed routes, with the last acknowledged
 * route set bounding the drop window. Before erasing terminal status, the service writes an
 * attempt-zero disposition, so a phone that missed status can still learn how the call ended.
 *
 * A link minted by a page that names its user carries that name sealed in its page copy; the
 * phone's offer names the user back, and the call it opens addresses them by it.
 *
 * Storage is reached only through {@link MailboxStore}, and every body it carries is sealed (with
 * the key that travels in the link fragment, the offer's reply key, or the call key), so the bucket
 * never sees plaintext.
 */
import type { StateExtensions } from "../http/surface-visibility.js";
import { unrefTimer, type CancelTimer } from "../util/timers.js";
import { describeMailboxFailure } from "./link-failure.js";
import { visibleState } from "../http/surface-visibility.js";
import type { CommandTransport } from "../bridge/allow-list.js";
import type { CommandAnswer, IncomingCommand } from "../bridge/commands.js";
import type { StateChange } from "../bridge/state-store.js";
import { fromBase64Url, newKey, newMailboxId, open, seal, toBase64Url } from "./crypto.js";
import type { EmitInput, EventKind, EventSink } from "../observability/events.js";
import { setTimeout as delay } from "node:timers/promises";
import { openDesiredState, opensAsMediaReady, sealMailboxState, type DesiredState, type MailboxAck } from "./call-objects.js";
import {
  LINK_VERSION,
  ROUTE_REFRESH_MARGIN_MS,
  OFFER_SCHEMA,
  answerAad,
  callChannelOf,
  type CallRoutes,
  type MailboxAnswer,
  type MailboxOffer,
  embedCaller,
  embedRoutes,
  embedStartOnOpen,
  encodeLink,
  offerAad,
  sealCaller,
  sealClaimantAnswer,
  sealRoutes,
} from "./link.js";
import { ObjectTooLargeError, type MailboxStore } from "./s3-store.js";
import {
  callRouteLifetime, DEFAULT_REJOIN_MINUTES, RejoinClaim, STATUS_URL_TTL_MS,
} from "./rejoin-policy.js";
import { openRejoinOffer, sealRejoinAnswer, sealRejoinResponse } from "./rejoin-wire.js";
import type { RejoinDisposition, RejoinOffer, RejoinRefusal, RejoinResponse } from "./rejoin-wire.js";
import type { RejoinRoutes } from "./link.js";
import type { SurfaceIdentity, VoiceCallRequest } from "@agtvox/contracts";

/** Lifetime of a minted link's presigned URLs, unless the signing credential expires sooner. */
export const MAILBOX_URL_TTL_MS = 15 * 60_000;

/**
 * Lifetime of the presigned status GET and control PUT URLs, unless the signing credential expires
 * sooner. They are presigned when the call is answered and outlive the link's URLs because they
 * are used for the whole call, not only to set it up. Only the phone whose offer was accepted
 * receives them.
 */
export { STATUS_URL_TTL_MS } from "./rejoin-policy.js";

/**
 * How long an ended call's last status stays in the bucket before the service erases it. The
 * phone's bounded read of how its call ended (`STATUS_STALE_MS`, 15 s, in `mailbox-connection.ts`)
 * plus one of its 3 s status polls must fit inside it.
 */
export const ENDED_STATUS_KEPT_MS = 20_000;

/**
 * How long {@link MailboxService.stop} waits for the erasures it started (or that were already in
 * flight) to land, so a shutdown leaves no call state behind without a hung storage call holding
 * the bridge's exit.
 */
export const STOP_ERASE_WAIT_MS = 2000;

/**
 * What an erased slot (an ended call's status, a consumed offer) is overwritten with: no bytes,
 * which opens as nothing. The mailbox's IAM policy grants no delete, so erasing is an overwrite.
 */
const ERASED = new Uint8Array(0);

/** A slot the service erases once it no longer needs what is in it. */
type ErasedSlot = "status" | "offer" | "media" | "rejoin";

/**
 * Longest gap between writes of the bridge's object while a phone holds the call. The phone treats
 * an object that stops changing for a few heartbeats as the laptop having gone away.
 */
export const STATUS_HEARTBEAT_MS = 5000;

/** How often the laptop reads the phone's sealed desired state while a phone holds the call. */
export const CONTROL_POLL_MS = 2000;

/** Largest desired-state object the laptop will read: a sealed `{ seq, muted, call, microphoneLost }` is about 130 bytes. */
export const MAX_CONTROL_BYTES = 1024;

/**
 * How often the laptop looks for the phone's media acknowledgement while a phone call is being set
 * up. Short, because the phone's microphone stays silent from the moment its media is up until
 * the bridge has committed the call to it (see `call-objects.ts`): this is most of that silence.
 */
export const MEDIA_POLL_MS = 250;

/**
 * How soon the bridge tries again to publish a committed call's first status after a failed write.
 * Short, because from the commit the laptop's voice model is muted and the phone's microphone stays
 * silent until that status lands.
 */
export const COMMIT_RETRY_MS = 250;

/**
 * How long one attempt at a committed call's first status may take before the bridge abandons it.
 * The phone gives each of its own requests about this long; a slower write is retried while the
 * call is still being committed. Once the call has ended, it bounds how long that call's last
 * attempt can hold back its final status.
 */
export const COMMITTED_STATUS_PUT_DEADLINE_MS = 5000;

/** Largest media acknowledgement the laptop will read: a sealed `{ mediaReady: true }` is about 50 bytes. */
export const MAX_MEDIA_BYTES = 256;

/** How often the laptop checks the mailbox for the phone's sealed offer. */
export const OFFER_POLL_MS = 1000;

/**
 * Largest offer object the laptop will read. A sealed offer is a few KB of SDP; anything bigger is
 * not one, and the cap stops a leaked offer PUT URL from making the laptop download a huge body on
 * every poll.
 */
export const MAX_OFFER_BYTES = 64 * 1024;

/**
 * The service's poll and heartbeat intervals. The defaults are the exported constants; a test
 * running a real bridge shortens them rather than faking the clock under it.
 */
export interface MailboxTimings {
  readonly offerPollMs: number;
  readonly statusHeartbeatMs: number;
  readonly controlPollMs: number;
  readonly mediaPollMs: number;
  readonly commitRetryMs: number;
  readonly committedStatusPutDeadlineMs: number;
  readonly endedStatusKeptMs: number;
}

const DEFAULT_TIMINGS: MailboxTimings = {
  offerPollMs: OFFER_POLL_MS,
  statusHeartbeatMs: STATUS_HEARTBEAT_MS,
  controlPollMs: CONTROL_POLL_MS,
  mediaPollMs: MEDIA_POLL_MS,
  commitRetryMs: COMMIT_RETRY_MS,
  committedStatusPutDeadlineMs: COMMITTED_STATUS_PUT_DEADLINE_MS,
  endedStatusKeptMs: ENDED_STATUS_KEPT_MS,
};

/** Collaborators and hooks the mailbox service needs from the bridge. */
export interface MailboxServiceOptions {
  /** Where mailbox objects live and how URLs to them are presigned. */
  readonly store: MailboxStore;
  /** Bytes of the companion page uploaded into each new mailbox. */
  readonly pageHtml: () => Promise<Uint8Array>;
  /**
   * Synchronously reserves this session's starting call before storage can yield. The bridge's
   * ordinary Call/bind guard and hang-up own the reservation just like any voice setup.
   * A null result refuses the offer without opening a voice session. A reservation opens voice
   * only when its `answerOffer` is called after storage preparation.
   */
  readonly reserveCall: (call: PhoneCallRequest, mailboxId: string) => ReservedPhoneCall | null;
  /** Opens replacement media against the same call, binding and retained conversation. */
  readonly reserveRejoin?: (call: PhoneCallRequest, mailboxId: string) => ReservedPhoneCall | null;
  /** Ends the retained call when its continuation window passes. */
  readonly rejoinExpired?: () => void;
  /** Ends the retained call if media setup fails after taking ownership at commit. */
  readonly rejoinCommitFailed?: () => void;
  readonly rejoinMinutes?: number;
  /** Retires any dropped call when a usable replacement invitation is installed. */
  readonly onMinted?: () => void;
  /**
   * Who holds the live call. A laptop call is handed to the phone whose offer arrives
   * ({@link ReservedPhoneCall.answerOffer}); a call a phone already holds is never taken over, so minting is refused
   * and a second phone is answered busy.
   */
  readonly liveCall: () => LiveCall;
  /**
   * Whether the bridge has agreed to stop and takes no new call. An offer that arrives then is
   * refused (`stopping`) without touching the laptop's call: handing it over would tell the laptop
   * page the call moved to a phone that never gets it.
   */
  readonly stopping: () => boolean;

  /**
   * The bridge's published state as the phone may see it (`remote-media`: no `remoteLink`),
   * with its run and revision; published to the phone while it holds the call.
   */
  readonly state: () => StateChange;
  /** The bridge's command dispatcher: how a change in the phone's desired state takes effect. */
  readonly dispatch: (surface: SurfaceIdentity, command: IncomingCommand, transport: CommandTransport) => Promise<CommandAnswer>;
  /** Called whenever {@link MailboxService.status} may have changed. */
  readonly onChanged?: () => void;
  /** Where the service records what happened to each link (`ids.mailbox`); silent when omitted. */
  readonly emit?: EventSink;
  /** Wall clock in ms; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Poll and heartbeat intervals; each defaults to its exported constant. */
  readonly timings?: Partial<MailboxTimings>;
}

/** Runs the binding and invitation install together after preparation finishes. */
export type InvitationCommit = (install: (bind?: () => void) => MintedLink) => Promise<MintedLink>;

/** A freshly minted pairing link and when its presigned URLs stop working. */
export interface MintedLink {
  /** Mailbox identifier, also the `calls/<id>/` object prefix. */
  readonly id: string;
  /** Shareable URL: the presigned page plus the `#m=` fragment carrying the mailbox id and key. */
  readonly link: string;
  /** ISO-8601 instant at which the link's URLs expire and the poll stops. */
  readonly expiresAt: string;
}

/**
 * What the bridge knows of the mailbox. `pending` is the one disposable link currently waiting for
 * a phone's offer (null when none was minted, it expired, or it was consumed), by its id and
 * expiry only: the link's fragment is its key, so the link itself goes only to the surface that
 * minted it. `remoteLive` is true while a call answered through the mailbox is in progress.
 */
export interface MailboxStatus {
  readonly pending: { readonly id: string; readonly expiresAt: string } | null;
  readonly remoteLive: boolean;
}

/** A phone's validated offer, as handed to the bridge: always from a known phone client. */
export type PhoneCallRequest = VoiceCallRequest & { readonly clientId: string; readonly standbyCues: boolean };

/**
 * One accepted offer's claim on the bound session while its channel is prepared. Releasing is
 * idempotent and invalidates late preparation results; after a successful start it is a no-op,
 * because preparation no longer owns cancellation of that live call.
 * @internal
 */
export interface ReservedPhoneCall {
  /**
   * Opens the phone session, publishes its SDP and waits for the claimant to acknowledge media.
   * A handover keeps the laptop in charge until that acknowledgement.
   */
  readonly answerOffer: (commit: (moving: boolean) => void, publishStagedAnswer: (sdp: string, signal: AbortSignal) => Promise<void>) => Promise<string>;
  /** Establishes this call once the phone owns it and its sealed SDP answer has been written. */
  readonly answerWritten: () => void;
  /** Aborts when a hang-up or release invalidates this offer's still-pending work. */
  readonly cancellation: AbortSignal;
  /** Cancels unfinished setup without waiting for storage; a successful start makes it a no-op. */
  readonly release: () => void;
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

/** Cancellation no longer applies once a link expired, was replaced, or consumed its one offer. */
export class MailboxNotPendingError extends Error {
  constructor() {
    super("This phone link is no longer pending.");
    this.name = "MailboxNotPendingError";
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

/** Object key the laptop rewrites with its sealed object for the phone while a phone holds the call. */
function statusKey(id: string): string {
  return `calls/${id}/status`;
}

/** Object key the phone rewrites with its sealed desired state during its call. */
function controlKey(id: string): string {
  return `calls/${id}/control`;
}

/** Object key the phone writes its sealed media acknowledgement to, once, during call setup. */
function mediaKey(id: string): string {
  return `calls/${id}/media`;
}

/** Independent slots for the continuation SDP handshake. */
function rejoinKey(id: string): string {
  return `calls/${id}/rejoin`;
}

function rejoinAnswerKey(id: string): string {
  return `calls/${id}/rejoin-answer`;
}

/** Object key of an erased slot of mailbox `id`. */
function erasedKey(id: string, slot: ErasedSlot): string {
  switch (slot) {
    case "status": return statusKey(id);
    case "offer": return offerKey(id);
    case "media": return mediaKey(id);
    case "rejoin": return rejoinKey(id);
  }
}

/** One minted mailbox while it waits for an offer; discarded once answered, expired or replaced. */
interface PendingMailbox {
  readonly current: () => boolean;
  readonly id: string;
  readonly key: Uint8Array;
  readonly expiresAt: string;
  /** Keeps reload URLs on the same immutable page version as the invitation. */
  readonly pageVersion: string | null;
  poll: ReturnType<typeof setInterval> | undefined;
  expiry: CancelTimer | undefined;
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
 * The call a mailbox answered, while it is up: where its objects go, how they are sealed, and
 * what the bridge last applied of the phone's desired state.
 */
interface RemoteCall {
  /** The optional call state fields this phone understands. */
  readonly extensions: StateExtensions;
  readonly id: string;
  /** The call key this call's objects are sealed under; only the accepted phone has it. */
  readonly callKey: Uint8Array;
  readonly rejoin: RemoteRejoin | null;
  /** The phone's surface identity: every command derived from its desired state is sent as it. */
  readonly surface: SurfaceIdentity;
  readonly heartbeat: ReturnType<typeof setInterval>;
  readonly controlPoll: ReturnType<typeof setInterval>;
  /**
   * The phone's desired state as last applied; a newer `seq` is compared with it. It starts as
   * what a call is at the moment it is answered (`seq` 0: unmuted, up), and a command the
   * dispatcher rejected leaves its part unchanged, so stating it again tries it again.
   */
  applied: DesiredState;
  /** The answer to the newest desired state applied, carried in every object written after it. */
  acks: MailboxAck[];
  /** True while a desired-state read is in flight, so slow storage never overlaps reads. */
  readingControl: boolean;
  /** Whether an unusable desired-state object was already logged, so it logs once per call. */
  warnedControl: boolean;
  /** True while a write of the bridge's object is in flight, so writes never overlap. */
  writing: boolean;
  /** Set when a write was asked for during a write; the newest object is written right after. */
  dirty: boolean;
  /** Whether a write failure was already logged, so a persistent failure logs once. */
  warnedWrite: boolean;
  /** Set once the call ended: no more polls, heartbeats or state-change writes. */
  ended: boolean;
  /**
   * The ending captured for the first owed publication after retirement. Kept independently
   * of the shared bridge state so delayed writes and acks cannot follow a later call.
   */
  finalState: StateChange | null;
  /**
   * Set when nothing more of the call's state is written: the service stopped, or the ended
   * call's status is being erased.
   */
  silenced: boolean;
  /**
   * The status's erasure once asked for: settles when it has landed or failed. `started` is set
   * when its write is issued; one asked for during a write starts once that write settles, so the
   * erasure is the last write.
   */
  erasure: { readonly done: Promise<void>; readonly settle: () => void; started: boolean } | null;
}

/** Continuation credential and route delivery belong to the call, across media sessions. */
interface RemoteRejoin {
  /** Proof belonging to the last committed media session. */
  readonly claim: RejoinClaim;
  /** The original request's call context, reused with each replacement SDP. */
  readonly request: PhoneCallRequest;
  /** Pins renewed page URLs to the same companion bundle. */
  readonly pageVersion: string | null;
  /** Reads replacement offers even while old media still appears live. */
  readonly poll: ReturnType<typeof setInterval>;
  /** Newest signed routes offered to the phone through status. */
  routes: RejoinRoutes;
  /** Signature expiry of the last acknowledged routes. */
  deliveredUntil: number;
  /** Signer expiry for those acknowledged routes, which can lag a credential rotation. */
  deliveredCredentialExpiry: number | null;
  /** The signing credential behind the current URLs, so renewal can follow credential rotation. */
  credentialExpiresAt: number | null;
  credentialIdentity: string | null;
  /** The fixed deadline and its credential constraint, measured when the call drops. */
  drop: { readonly until: number; readonly limited: boolean } | null;
  /** Retires a dropped call even if the phone sends no offer. */
  expiry: ReturnType<typeof setTimeout> | null;
  /** Highest authenticated attempt consumed with the current or a prior proof. */
  attempt: number;
  /** Includes only committed media, so the phone can recover a rotated proof after reload. */
  committedAttempt: number | undefined;
  /** Excludes overlapping poll work on the same request slot. */
  reading: boolean;
  /** Excludes overlapping signing work for the same route revision. */
  refreshing: boolean;
  /** The call-wide ending, kept with the final status until its erasure. */
  ended: RejoinDisposition | undefined;
  /** Orders the final disposition after any SDP answer already going to the object store. */
  answers: Promise<void>;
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

/** Whether a write was asked for during a write; a function for the same reason. */
function isDirty(remote: RemoteCall): boolean {
  return remote.dirty;
}

/** Whether the service stopped while `remote` was up; a function for the same reason. */
function isSilenced(remote: RemoteCall): boolean {
  return remote.silenced;
}

/** What a call is the moment the phone's offer is answered, before the phone has stated anything. */
const ANSWERED_CALL: DesiredState = { seq: 0, muted: false, call: "up", microphoneLost: false };

/** Stops waiting on store stages that cannot take a signal, including SDK credential resolution. */
async function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  let abort = (): void => undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      abort = (): void => { reject(signal.reason instanceof Error ? signal.reason : new Error("Invitation preparation was cancelled")); };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    })]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/**
 * Mints disposable mailbox links and answers the single sealed offer each one receives.
 * At most one mailbox is pending at a time; minting again replaces it.
 */
export class MailboxService {
  readonly #opts: MailboxServiceOptions;
  readonly #now: () => number;
  readonly #timings: MailboxTimings;
  #pending: PendingMailbox | null = null;
  /** Accepted offers preparing their channel or opening their voice session: already starting calls. */
  readonly #preparing = new Map<ReservedPhoneCall, (() => boolean) | null>();
  /**
   * The mailbox whose accepted voice call is still current, even while its answer upload
   * waits. Retirement clears this identity so an old upload cannot reinstall its channel
   * or abort a call subsequently accepted through another mailbox.
   */
  #answeredMailboxId: string | null = null;
  /**
   * A phone call the bridge already holds whose objects wait for its committed status to land
   * before they start; `ended` records that the call ended meanwhile, so they end as they start,
   * and `finalState` is the bridge's state captured at that ending. Only that snapshot is ever
   * published to this phone after it ended, however late its objects start and whatever the
   * bridge was bound to by then.
   */
  #registering: {
    readonly id: string;
    readonly reservation: ReservedPhoneCall;
    ended: RejoinDisposition | null;
    finalState: StateChange | null;
    readonly retire: AbortController;
  } | null = null;
  /**
   * Committed offers whose call ended while they were registering, with the ending captured.
   * They no longer hold an invitation anyone could still use, so they do not block `ready`.
   */
  readonly #endedRegistrations = new WeakSet<ReservedPhoneCall>();
  /** The answered call whose status the phone reads; null when no phone holds the call. */
  #remote: RemoteCall | null = null;
  /** Incremented per mint so a mint overtaken by a newer one does not install itself. */
  #generation = 0;
  /** Set by {@link stop}; an answer still in flight then publishes nothing. */
  #stopped = false;
  /** Ended calls whose last status is still kept for their phone, with the timer that erases it. */
  readonly #erasures = new Map<RemoteCall, ReturnType<typeof setTimeout>>();
  /** Erasures not yet settled, of either slot; {@link stop} waits for them. */
  readonly #erasing = new Set<Promise<void>>();

  constructor(opts: MailboxServiceOptions) {
    this.#opts = opts;
    this.#now = opts.now ?? Date.now;
    this.#timings = { ...DEFAULT_TIMINGS, ...opts.timings };
  }

  /**
   * Creates a new mailbox, replacing any pending one, and starts polling it for an offer. When
   * `userName` is given (the minting page's user), the page copy carries it sealed, so the phone's
   * call addresses the same person. Rejects with {@link MailboxBusyError} while a phone holds the
   * call, or with an error if the signing credentials would make the presigned URLs unusable.
   * A binding transaction keeps the prior invitation until its synchronous commit can install the
   * new one.
   */
  async mint(userName: string | null = null, current: () => boolean = () => true, signal?: AbortSignal, commit?: InvitationCommit, startOnOpen = false): Promise<MintedLink> {
    if (this.#opts.liveCall() === "phone") throw new MailboxBusyError();
    signal?.throwIfAborted();
    if (this.#opts.stopping()) throw new Error("The bridge is stopping.");
    const generation = commit === undefined ? ++this.#generation : this.#generation;
    if (commit === undefined) this.#close(this.#pending);

    const prepare = async () => {
      const { store } = this.#opts;
      const ttlMs = await this.#effectiveTtl();
      signal?.throwIfAborted();
      const id = newMailboxId();
      const key = newKey();
      const ticket = { v: LINK_VERSION, id, key } as const;
      // The offer and answer URLs come first: this mailbox's copy of the page carries them sealed
      // inside it, which keeps the link itself short. The call-time URLs are not among them: they go
      // only to the phone whose offer is accepted.
      const [offerPutUrl, answerGetUrl] = await Promise.all([
        store.presign("PUT", offerKey(id), ttlMs, "application/octet-stream"),
        store.presign("GET", answerKey(id), ttlMs),
      ]);
      signal?.throwIfAborted();
      const sealedRoutes = await sealRoutes(ticket, { offerPutUrl, answerGetUrl });
      const withRoutes = embedRoutes(new TextDecoder().decode(await this.#opts.pageHtml()), sealedRoutes);
      const addressed = userName === null ? withRoutes : embedCaller(withRoutes, await sealCaller(ticket, userName));
      const page = startOnOpen ? embedStartOnOpen(addressed) : addressed;
      signal?.throwIfAborted();
      const pageVersion = await store.putObject(pageKey(id), new TextEncoder().encode(page), "text/html; charset=utf-8", signal);
      signal?.throwIfAborted();
      // A readable version pins the page to this write, so a later write to the key cannot swap it.
      // Stores that cannot serve a version, including R2, report an unversioned write and the link
      // reads the page by key.
      const pageUrl = await store.presign("GET", pageKey(id), ttlMs, undefined, pageVersion ?? undefined);
      return { id, key, ticket, pageUrl, ttlMs, pageVersion };
    };
    const { id, key, ticket, pageUrl, ttlMs, pageVersion } = await abortable(prepare(), signal);
    const install = (bind?: () => void): MintedLink => {
      if (generation !== this.#generation) {
        throw new Error("Mailbox mint was superseded by a newer mint");
      }

      signal?.throwIfAborted();
      if (this.#opts.stopping()) throw new Error("The bridge is stopping.");
      if (this.#opts.liveCall() === "phone") throw new MailboxBusyError();
      const link = encodeLink(pageUrl, ticket);
      const expiresAt = new Date(this.#now() + ttlMs).toISOString();
      const pending: PendingMailbox = {
        current,
        id,
        key,
        expiresAt,
        pageVersion,
        poll: undefined,
        expiry: undefined,
        inFlight: false,
        closed: false,
        warnedRead: false,
        warnedOffer: false,
      };
      bind?.();
      if (commit !== undefined) this.#generation += 1;
      if (!current()) throw new Error("The binding changed while minting its invitation");
      this.#close(this.#pending, false);
      pending.poll = setInterval(() => void this.#tick(pending), this.#timings.offerPollMs);
      pending.poll.unref();
      // One poll past the URLs' expiry: an offer PUT in their last second lands after the final
      // in-TTL tick, and the phone would otherwise wait a minute for an answer that never comes.
      pending.expiry = unrefTimer(() => {
        this.#emit({ level: "info", kind: "mailbox.expired", msg: "expired without an offer", ids: { mailbox: id }, data: {} });
        this.#close(pending);
      }, ttlMs + this.#timings.offerPollMs);
      this.#pending = pending;
      this.#opts.onMinted?.();
      if (bind !== undefined) this.retireInvalidInvitation();
      this.#changed();
      return { id, link, expiresAt };
    };
    return commit === undefined ? install() : abortable(commit(install), signal);
  }

  /**
   * Retires exactly the displayed, unconsumed link before any await. Late offer reads and
   * decryptions cannot claim it, and notice publication never changes a newer link's authority.
   * A failed notice still leaves the link disabled locally; storage is attempted only once.
   */
  async cancel(id: string): Promise<void> {
    const pending = this.#pending;
    if (pending?.id !== id || pending.closed || this.#now() >= Date.parse(pending.expiresAt)) {
      throw new MailboxNotPendingError();
    }
    this.#close(pending);
    try {
      await this.#putAnswer(pending, { cancelled: true });
    } catch (err) {
      // Storage failure cannot reverse retirement or silently claim remote notification.
      const { cause } = describeMailboxFailure(err);
      throw new Error(`The link is disabled locally, but the phone could not be told (${cause}). Ask for a fresh link.`);
    }
  }

  /**
   * The pending link's id and expiry (if one is pending) and whether a mailbox-answered call is
   * live. Never the link: its fragment is the key, and only the minting surface receives it.
   */
  status(): MailboxStatus {
    const p = this.#pending;
    return {
      pending: p ? { id: p.id, expiresAt: p.expiresAt } : null,
      remoteLive: this.#answeredMailboxId !== null,
    };
  }

  /**
   * Tells the service the call it answered has ended, clearing `remoteLive`. The phone's object is
   * written once more, after the bridge has published the ended call, and erased
   * {@link ENDED_STATUS_KEPT_MS} later.
   */
  noteCallEnded(rejoinEnded: RejoinDisposition = "ended"): void {
    const registering = this.#registering;
    if (registering !== null) {
      registering.ended ??= rejoinEnded;
      // The bridge publishes the ended call right after telling the service, in the same turn, so
      // the ending is captured a microtask later, as `#finalState` does: before anything can
      // rebind the bridge, and only then does this registration stop holding an invitation.
      queueMicrotask(() => {
        registering.finalState ??= structuredClone(this.#opts.state());
        this.#endedRegistrations.add(registering.reservation);
      });
      // Its ending is published once the call's objects start; stop retrying its committed status.
      registering.retire.abort();
    }
    const remote = this.#remote;
    const retry = remote?.rejoin;
    if (remote !== null && retry != null) {
      retry.ended = rejoinEnded;
      retry.answers = retry.answers.then(() => this.#writeDisposition(remote, rejoinEnded));
      this.#track(retry.answers);
      if (rejoinEnded === "revoked" || rejoinEnded === "continued") {
        this.#emit({ level: "info", kind: "call.rejoin-revoked", msg: "phone rejoin revoked", ids: { mailbox: remote.id }, data: {} });
      }
    }
    this.#endRemote();
    // The bridge publishes the ended call right after telling the service, in the same turn.
    if (remote !== null) {
      queueMicrotask(() => void this.#writeState(remote, true));
      this.#scheduleErase(remote);
    }
    if (this.#answeredMailboxId === null) return;
    this.#answeredMailboxId = null;
    this.#changed();
  }

  /**
   * The surface id every command derived from the live phone call's desired state is dispatched
   * as (its mailbox's id), or null while no phone call's objects are live. Lets the bridge tell
   * the phone holding the call from any other surface that claims the `remote-media` role.
   */
  liveRemoteSurfaceId(): string | null {
    return this.#remote?.surface.id ?? null;
  }

  /** The active deadline and whether it was shortened by the confirmed routes' credential. */
  get awaitingRejoin(): { readonly until: number; readonly limited: boolean } | null {
    return this.#remote?.rejoin?.drop ?? null;
  }

  /** Presigning rounds down to whole seconds, so the route can expire just before its signer. */
  #credentialLimitsDeliveredRoutes(rejoin: RemoteRejoin): boolean {
    return rejoin.deliveredCredentialExpiry !== null && rejoin.deliveredCredentialExpiry - rejoin.deliveredUntil < 1000;
  }

  /** Signs no routes and exposes no secrets while describing the available rejoin window. */
  rejoinReadiness(credentialExpiry: Date | null, credentialsKnown: boolean): {
    readonly configuredMinutes: number; readonly effectiveMs: number | null; readonly limited: boolean;
  } {
    const configuredMinutes = this.#rejoinMinutes;
    const configuredMs = configuredMinutes * 60_000;
    const now = this.#now();
    const retry = this.#remote?.rejoin;
    const routeMs = retry !== null && retry !== undefined
      ? retry.deliveredUntil - now - ROUTE_REFRESH_MARGIN_MS
      : credentialsKnown ? callRouteLifetime(configuredMinutes, credentialExpiry === null ? null : credentialExpiry.getTime() - now) - ROUTE_REFRESH_MARGIN_MS : null;
    const availableMs = routeMs === null ? null : Math.max(0, Math.min(configuredMs, routeMs));
    const awaiting = this.awaitingRejoin;
    return {
      configuredMinutes,
      effectiveMs: awaiting === null ? availableMs : Math.max(0, awaiting.until - now),
      limited: awaiting?.limited ?? (availableMs !== null && availableMs < configuredMs
        && (retry == null ? credentialExpiry !== null : this.#credentialLimitsDeliveredRoutes(retry))),
    };
  }

  /** Keeps the call on this mailbox after losing its provider session. */
  notePhoneDrop(reason: "connection-lost" | "sideband" | "phone-reported"): boolean {
    const remote = this.#remote;
    const retry = remote?.rejoin;
    if (remote == null || retry == null || this.#rejoinMinutes === 0 || this.#opts.stopping()) return false;
    if (retry.drop !== null) return true;
    const now = this.#now();
    const configuredUntil = now + this.#rejoinMinutes * 60_000;
    const routeUntil = retry.deliveredUntil - ROUTE_REFRESH_MARGIN_MS;
    const until = Math.min(configuredUntil, routeUntil);
    retry.drop = { until, limited: routeUntil < configuredUntil && this.#credentialLimitsDeliveredRoutes(retry) };
    retry.expiry = setTimeout(() => { this.#expireRejoin(remote, retry); }, Math.max(0, until - now));
    retry.expiry.unref();
    this.#emit({ level: "info", kind: "call.phone-dropped", msg: "phone disconnected", ids: { mailbox: remote.id }, data: { reason } });
    return true;
  }

  /** Both the timer and a late request enforce the same published drop deadline. */
  #expireRejoin(remote: RemoteCall, retry: RemoteRejoin): void {
    if (this.#remote !== remote || retry.drop === null) return;
    this.#emit({ level: "info", kind: "call.rejoin-expired", msg: "phone rejoin window expired", ids: { mailbox: remote.id }, data: {} });
    this.#opts.rejoinExpired?.();
  }

  get #rejoinMinutes(): number {
    return this.#opts.rejoinMinutes ?? DEFAULT_REJOIN_MINUTES;
  }

  /** Tells the service the bridge's state changed; a phone holding the call is sent it. */
  noteStateChanged(): void {
    if (this.#remote !== null) void this.#writeState(this.#remote);
  }

  /**
   * Cancels any pending mailbox, the phone's objects and their timers; used at server shutdown.
   * Any terminal disposition precedes erasure. Shutdown skips the normal retention period,
   * since no bridge is left to keep or erase status later. Resolves once the outstanding writes
   * and erasures have landed or failed, or after
   * {@link STOP_ERASE_WAIT_MS}, whichever is first; it never rejects.
   */
  stop(): Promise<void> {
    this.#stopped = true;
    this.noteCallEnded();
    for (const reservation of this.#preparing.keys()) reservation.release();
    this.#preparing.clear();
    this.#answeredMailboxId = null;
    this.#generation++;
    this.#close(this.#pending);
    const retired = [...this.#erasures.keys()];
    for (const timer of this.#erasures.values()) clearTimeout(timer);
    this.#erasures.clear();
    for (const call of retired) this.#eraseState(call);
    const pending = [...this.#erasing];
    if (pending.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const deadline = setTimeout(resolve, STOP_ERASE_WAIT_MS);
      void Promise.all(pending).then(() => {
        clearTimeout(deadline);
        resolve();
      });
    });
  }

  /**
   * Starts the call-time objects for the call mailbox `p` just answered, beginning now, sealed
   * under the call key sent to its phone. Skipped when the call already ended or the service
   * stopped while the answer was being delivered. `warnedWrite` says a write failure was already
   * logged for this call (its committed status), so a persistent failure still logs once.
   */
  #startRemote(p: PendingMailbox, extensions: StateExtensions, routes: CallRoutes, warnedWrite: boolean, request: PhoneCallRequest,
    continuation: { readonly claim: RejoinClaim; readonly credentialExpiresAt: number | null; readonly credentialIdentity: string | null } | null,
    finalState: StateChange | null = null): void {
    if (this.#stopped || this.#answeredMailboxId !== p.id) return;
    this.#endRemote();
    const remote: RemoteCall = {
      extensions,
      id: p.id,
      callKey: routes.callKey,
      rejoin: routes.rejoin === undefined || continuation === null ? null : {
        ...continuation,
        request,
        pageVersion: p.pageVersion,
        poll: setInterval(() => void this.#readRejoin(remote), this.#timings.offerPollMs),
        routes: routes.rejoin.routes,
        deliveredUntil: routes.rejoin.routes.expiresAt,
        deliveredCredentialExpiry: continuation.credentialExpiresAt,
        drop: null,
        expiry: null,
        attempt: 0,
        committedAttempt: undefined,
        reading: false,
        refreshing: false,
        ended: undefined,
        answers: Promise.resolve(),
      },
      surface: { host: "phone", role: "remote-media", id: p.id },
      heartbeat: setInterval(() => {
        void this.#writeState(remote);
        void this.#refreshRoutes(remote);
      }, this.#timings.statusHeartbeatMs),
      controlPoll: setInterval(() => void this.#readDesired(remote), this.#timings.controlPollMs),
      applied: ANSWERED_CALL,
      acks: [],
      readingControl: false,
      warnedControl: false,
      writing: false,
      dirty: false,
      warnedWrite,
      ended: false,
      finalState,
      silenced: false,
      erasure: null,
    };
    remote.heartbeat.unref();
    remote.controlPoll.unref();
    remote.rejoin?.poll.unref();
    this.#remote = remote;
    // A call that already ended publishes only its captured ending, which the caller ends it with.
    if (finalState === null) void this.#writeState(remote);
  }

  #endRemote(): void {
    const remote = this.#remote;
    if (remote === null) return;
    remote.ended = true;
    clearInterval(remote.heartbeat);
    clearInterval(remote.controlPoll);
    if (remote.rejoin !== null) {
      remote.rejoin.claim.discard();
      clearInterval(remote.rejoin.poll);
      if (remote.rejoin.expiry !== null) clearTimeout(remote.rejoin.expiry);
    }
    this.#remote = null;
  }

  /** Renews signatures while there is still time to deliver a full drop window to the phone. */
  async #refreshRoutes(remote: RemoteCall): Promise<void> {
    const retry = remote.rejoin;
    if (retry === null || retry.refreshing || remote.ended || retry.drop !== null) return;
    retry.refreshing = true;
    try {
      const { credentialExpiresAt, credentialIdentity } = await this.#signer();
      const now = this.#now();
      const changed = credentialExpiresAt !== retry.credentialExpiresAt || credentialIdentity !== retry.credentialIdentity;
      const fullWindow = this.#rejoinMinutes * 60_000 + ROUTE_REFRESH_MARGIN_MS;
      if (!changed && retry.routes.expiresAt - now > fullWindow + this.#timings.statusHeartbeatMs) return;
      // An unchanged credential at the expiry boundary cannot extend the routes by a full
      // signing second. Republishing then would race the phone's delivery acknowledgement.
      if (!changed && credentialExpiresAt !== null && credentialExpiresAt - retry.routes.expiresAt < 1000) return;
      const lifetime = callRouteLifetime(this.#rejoinMinutes, credentialExpiresAt === null ? null : credentialExpiresAt - now);
      const expiresAt = now + Math.floor(lifetime / 1000) * 1000;
      if (expiresAt <= now || (!changed && expiresAt <= retry.routes.expiresAt)) return;
      const routes = await this.#signRejoinRoutes(remote.id, retry.pageVersion, now, expiresAt, retry.routes.revision + 1);
      if (hasEnded(remote) || this.awaitingRejoin !== null) return;
      retry.routes = routes;
      retry.credentialExpiresAt = credentialExpiresAt;
      retry.credentialIdentity = credentialIdentity;
      await this.#writeState(remote);
    } catch {
      // The last signed set remains authoritative if the signer cannot refresh it.
    } finally {
      retry.refreshing = false;
    }
  }

  /** Consumes the one-slot request before doing any work with its reply key. */
  async #readRejoin(remote: RemoteCall): Promise<void> {
    const retry = remote.rejoin;
    if (retry === null || retry.reading || remote.ended || this.#rejoinMinutes === 0) return;
    retry.reading = true;
    try {
      const body = await this.#opts.store.getObject(rejoinKey(remote.id), MAX_OFFER_BYTES);
      if (body === null || body.byteLength === 0 || hasEnded(remote)) return;
      await this.#erase(remote.id, "rejoin");
      const offer = await openRejoinOffer(remote.callKey, remote.id, body).catch(() => null);
      if (offer !== null) await this.#answerRejoin(remote, retry, offer);
    } catch {
      // A later poll can make progress after a transient store failure.
    } finally {
      retry.reading = false;
    }
  }

  /** Validates continuity before replacing any media, then commits the proof with that media. */
  async #answerRejoin(remote: RemoteCall, retry: RemoteRejoin, offer: RejoinOffer): Promise<void> {
    const { attempt } = offer;
    const refuse = async (reason: RejoinRefusal): Promise<void> => {
      this.#emit({ level: "info", kind: "call.rejoin-refused", msg: "phone rejoin refused", ids: { mailbox: remote.id }, data: { reason } });
      await this.#writeRejoinAnswer(remote, retry, { attempt, outcome: { refused: reason } });
    };
    if (remote.ended || this.#opts.stopping()) return;
    if (!retry.claim.matches(offer.claim)) return refuse("bad-claim");
    const cutoff = (): number => retry.drop?.until ?? retry.deliveredUntil - ROUTE_REFRESH_MARGIN_MS;
    if (this.#now() >= cutoff()) {
      if (retry.drop !== null) this.#expireRejoin(remote, retry);
      else await refuse("busy");
      return;
    }
    if (attempt <= retry.attempt) return;
    retry.attempt = attempt;
    const reservation = this.#opts.reserveRejoin?.({ ...retry.request, sdpOffer: offer.sdp }, remote.id);
    if (reservation == null) return refuse("busy");
    this.#emit({ level: "info", kind: "call.phone-dropped", msg: "phone reconnect diagnostics", ids: { mailbox: remote.id },
      data: { reason: offer.reason ?? "phone-reported", transitions: offer.transitions ?? [] } });
    const next = newKey();
    try {
      await reservation.answerOffer(() => {
        if (this.#now() >= cutoff() || remote.ended) {
          this.#expireRejoin(remote, retry);
          throw new Error("Phone rejoin expired.");
        }
        retry.claim.rotate(next);
        retry.drop = null;
        if (retry.expiry !== null) clearTimeout(retry.expiry);
        retry.expiry = null;
        retry.committedAttempt = attempt;
      }, async (sdp, signal) => {
        const accepted = await sealRejoinAnswer(fromBase64Url(offer.replyKey), remote.id, attempt, { sdp, claim: toBase64Url(next) });
        await abortable(this.#writeRejoinAnswer(remote, retry, { attempt, outcome: { accepted } }, signal), signal);
        await this.#waitForPhoneMedia(remote, signal, attempt);
      });
      reservation.answerWritten();
      this.#emit({ level: "info", kind: "call.phone-rejoined", msg: "phone call rejoined", ids: { mailbox: remote.id }, data: {} });
    } catch {
      if (!hasEnded(remote)) {
        if (retry.committedAttempt === attempt) {
          this.#opts.rejoinCommitFailed?.();
          if (!hasEnded(remote)) this.noteCallEnded();
        } else {
          await refuse("failed-start");
        }
      }
    } finally {
      reservation.release();
    }
  }

  /** Writes attempts in order so none can overwrite the call-wide disposition. */
  #writeRejoinAnswer(remote: RemoteCall, retry: RemoteRejoin, response: RejoinResponse, signal?: AbortSignal): Promise<void> {
    const write = retry.answers.then(async () => {
      if (response.attempt !== 0 && remote.ended) return;
      const body = await sealRejoinResponse(remote.callKey, remote.id, response);
      signal?.throwIfAborted();
      await this.#opts.store.putObject(rejoinAnswerKey(remote.id), body, "application/octet-stream", signal);
    });
    retry.answers = write.catch(() => undefined);
    return write;
  }

  /** Attempt zero leaves the reason readable after the short final status is erased. */
  async #writeDisposition({ id, callKey }: Pick<CallRoutes, "id" | "callKey">, ended: RejoinDisposition): Promise<void> {
    const outcome = ended === "continued" ? { refused: "revoked" as const, continued: true as const } : { refused: ended };
    try {
      const body = await sealRejoinResponse(callKey, id, { attempt: 0, outcome });
      await this.#opts.store.putObject(rejoinAnswerKey(id), body, "application/octet-stream", AbortSignal.timeout(STOP_ERASE_WAIT_MS));
    } catch (err) {
      const { message: error, cause } = describeMailboxFailure(err);
      this.#emit({ level: "warn", kind: "mailbox.answer-failed", msg: "could not publish the phone call ending",
        ids: { mailbox: id }, data: { error, cause } });
    }
  }

  /** Erases `remote`'s ended status once its phone has had {@link ENDED_STATUS_KEPT_MS} to read it. */
  #scheduleErase(remote: RemoteCall): void {
    const timer = setTimeout(() => {
      this.#erasures.delete(remote);
      this.#eraseState(remote);
    }, this.#timings.endedStatusKeptMs);
    timer.unref();
    this.#erasures.set(remote, timer);
  }

  /**
   * Overwrites `remote`'s status with {@link ERASED} and writes no more of its state. A write
   * still in flight lands first and the erasure follows it, so the erasure is the last write.
   * Idempotent; the erasure is tracked until it settles.
   */
  #eraseState(remote: RemoteCall): void {
    remote.silenced = true;
    if (remote.erasure === null) {
      let settle: () => void = () => undefined;
      const done = new Promise<void>((resolve) => {
        settle = resolve;
      });
      remote.erasure = { done, settle, started: false };
      this.#track(done);
    }
    if (!remote.writing) this.#startStatusErasure(remote);
  }

  /** Issues the status erasure asked for, once; see {@link #eraseState}. */
  #startStatusErasure(remote: RemoteCall): void {
    const erasure = remote.erasure;
    if (erasure === null || erasure.started) return;
    erasure.started = true;
    void (remote.rejoin?.answers ?? Promise.resolve())
      .then(() => this.#erase(remote.id, "status")).then(erasure.settle);
  }

  /** Erases mailbox `id`'s consumed offer: it carries the reply key, and the link key opens it. */
  #eraseOffer(id: string): void {
    this.#track(this.#erase(id, "offer"));
  }

  /** Keeps `erasure` in {@link #erasing} until it settles. */
  #track(erasure: Promise<void>): void {
    this.#erasing.add(erasure);
    void erasure.then(() => this.#erasing.delete(erasure));
  }

  /** Overwrites `slot` of mailbox `id` with {@link ERASED}. A failure is logged, never thrown. */
  async #erase(id: string, slot: ErasedSlot): Promise<void> {
    try {
      await this.#opts.store.putObject(erasedKey(id, slot), ERASED, "application/octet-stream");
    } catch (err) {
      const { message: error, cause } = describeMailboxFailure(err);
      this.#emit({
        level: "warn",
        kind: "mailbox.erase-failed",
        msg: `erasing the mailbox's ${slot} failed: ${error}`,
        ids: { mailbox: id },
        data: { slot, error, cause },
      });
    }
  }

  /**
   * Seals and writes the bridge's newest object for the phone. A write asked for mid-write runs
   * once that write settles, so the phone ends up with the latest. After the call ended only an
   * `owed` write runs: the last state of the call, or the ack of a desired state applied as it
   * ended. Its first owed publication captures the ending before waiting on an in-flight write;
   * every later pass uses that snapshot. Failures are logged once per call and never thrown. A
   * final publication queued behind a failed live write is still drained once; other failures
   * wait for the next change or heartbeat.
   */
  async #writeState(remote: RemoteCall, owed = false): Promise<void> {
    if (remote.silenced || (remote.ended && !owed)) return;
    if (remote.ended) this.#finalState(remote);
    if (remote.writing) {
      remote.dirty = true;
      return;
    }
    remote.writing = true;
    try {
      do {
        remote.dirty = false;
        const change = remote.ended ? remote.finalState : this.#opts.state();
        // Retirement can occur while a live publication awaits storage. Its owed
        // publication owns the ending; a live dirty pass must not capture one early.
        if (change === null) return;
        const body = await sealMailboxState(remote.callKey, remote.id, {
          ...change, state: visibleState(change.state, "remote-media", remote.extensions), acks: remote.acks,
          ...(remote.rejoin === null ? {} : remote.ended ? {
            rejoinEnded: remote.rejoin.ended,
          } : { routes: remote.rejoin.routes, rejoinAttempt: remote.rejoin.committedAttempt }),
        });
        if (isSilenced(remote)) return;
        try {
          await this.#opts.store.putObject(statusKey(remote.id), body, "application/octet-stream");
        } catch (err) {
          if (!remote.warnedWrite) {
            remote.warnedWrite = true;
            const { message: error, cause } = describeMailboxFailure(err);
            this.#emit({
              level: "warn",
              kind: "mailbox.status-write-failed",
              msg: `publishing status to the phone failed: ${error}`,
              ids: { mailbox: remote.id },
              data: { error, cause },
            });
          }
          if (!remote.ended || !isDirty(remote) || isSilenced(remote)) return;
        }
      } while (isDirty(remote) && !isSilenced(remote));
    } finally {
      remote.writing = false;
      this.#startStatusErasure(remote);
    }
  }

  /**
   * The state belonging to an ended call's owed publication, captured once after the bridge
   * publishes its ending. A copy keeps even nested state independent of later shared updates.
   * Preparing an owed ack uses the same snapshot and revision as the final state write.
   */
  #finalState(remote: RemoteCall): StateChange {
    return remote.finalState ??= structuredClone(this.#opts.state());
  }

  /**
   * Reads the phone's sealed desired state and applies one with a newer `seq`. A missing object
   * (403/404) or a read error is no news; a body that does not open under the call key as a desired
   * state (anything another link holder or bucket writer could make, a command least of all) is
   * never acted on and is logged once per call, by why it failed, never by its contents.
   */
  async #readDesired(remote: RemoteCall): Promise<void> {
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
      let desired: DesiredState;
      try {
        desired = await openDesiredState(remote.callKey, remote.id, body);
      } catch {
        if (!remote.warnedControl) {
          remote.warnedControl = true;
          const error = "the desired state could not be opened or validated";
          const cause = "invalid-object" as const;
          this.#emit({
            level: "warn",
            kind: "mailbox.controls-ignored",
            msg: `ignoring the phone's desired state: ${error}`,
            ids: { mailbox: remote.id },
            data: { error, cause },
          });
        }
        return;
      }
      if (hasEnded(remote) || desired.seq <= remote.applied.seq) return;
      await this.#applyDesired(remote, desired);
    } finally {
      remote.readingControl = false;
    }
  }

  /**
   * Turns the difference between `desired` and the last applied state into commands from the
   * phone (a mute change, then a lost or recovered microphone, then a hang-up), dispatches them over the `stored` transport, and acks
   * `desired.seq` with the revision reached and each command's answer. Command ids are derived
   * from the `seq`, so a repeated read of one object is the same command to the dispatcher.
   */
  async #applyDesired(remote: RemoteCall, desired: DesiredState): Promise<void> {
    const rejoin = remote.rejoin;
    if (rejoin !== null && desired.routesRevision === rejoin.routes.revision) {
      rejoin.deliveredUntil = rejoin.routes.expiresAt;
      rejoin.deliveredCredentialExpiry = rejoin.credentialExpiresAt;
    }
    const outcomes: MailboxAck["outcomes"] = [];
    let { muted, call, microphoneLost } = remote.applied;
    if (desired.muted !== muted) {
      const answer = await this.#dispatchFor(remote, desired.seq, "mute", "call.setMuted", { muted: desired.muted });
      outcomes.push({ name: "call.setMuted", answer });
      if (answer.type === "ack") muted = desired.muted;
    }
    if (desired.microphoneLost !== microphoneLost) {
      const lost = desired.microphoneLost;
      const answer = await this.#dispatchFor(remote, desired.seq, "microphone", "call.reportMicrophone", { lost });
      outcomes.push({ name: "call.reportMicrophone", answer });
      if (answer.type === "ack") microphoneLost = lost;
    }
    if (desired.call === "ended" && call === "up") {
      const answer = await this.#dispatchFor(remote, desired.seq, "hang-up", "call.hangUp", {});
      outcomes.push({ name: "call.hangUp", answer });
      if (answer.type === "ack") call = "ended";
    }
    remote.applied = { seq: desired.seq, muted, call, microphoneLost };
    const change = remote.ended ? this.#finalState(remote) : this.#opts.state();
    remote.acks = [{ seq: desired.seq, rev: change.rev, outcomes }];
    // Owed even if the call ended meanwhile (a hang-up ends it): the phone waits on this ack.
    await this.#writeState(remote, true);
  }

  #dispatchFor(remote: RemoteCall, seq: number, part: string, name: string, args: unknown): Promise<CommandAnswer> {
    return this.#opts.dispatch(remote.surface, { id: `phone-${String(seq)}-${part}`, name, args }, "stored");
  }

  /**
   * Presigns the call-time objects' URLs for the call mailbox `p` is answering and mints the call
   * key that seals them: the channel only the accepted phone receives.
   */
  async #callRoutes(p: PendingMailbox, signal: AbortSignal): Promise<CallRoutes> {
    const { store } = this.#opts;
    const ttlMs = await this.#statusTtl();
    signal.throwIfAborted();
    const [statusGetUrl, controlPutUrl, mediaPutUrl] = await Promise.all([
      store.presign("GET", statusKey(p.id), ttlMs),
      store.presign("PUT", controlKey(p.id), ttlMs, "application/octet-stream"),
      store.presign("PUT", mediaKey(p.id), ttlMs, "application/octet-stream"),
    ]);
    return { id: p.id, callKey: newKey(), statusGetUrl, controlPutUrl, mediaPutUrl };
  }

  /** Uses the same signing lifetime on either supported object store. */
  async #signRejoinRoutes(id: string, pageVersion: string | null, now: number, expiresAt: number, revision: number): Promise<RejoinRoutes> {
    const { store } = this.#opts;
    const ttlMs = expiresAt - now;
    const type = "application/octet-stream";
    const [status, control, media, rejoin, rejoinAnswer, page] = await Promise.all([
      store.presign("GET", statusKey(id), ttlMs),
      store.presign("PUT", controlKey(id), ttlMs, type),
      store.presign("PUT", mediaKey(id), ttlMs, type),
      store.presign("PUT", rejoinKey(id), ttlMs, type),
      store.presign("GET", rejoinAnswerKey(id), ttlMs),
      store.presign("GET", pageKey(id), ttlMs, undefined, pageVersion ?? undefined),
    ]);
    return { status, control, media, rejoin, rejoinAnswer, page, expiresAt, revision };
  }

  /** The credential identifier never reaches a status, answer, or diagnostic. */
  async #signer(): Promise<{ readonly credentialExpiresAt: number | null; readonly credentialIdentity: string | null }> {
    const { store } = this.#opts;
    const signer = await store.signingCredential?.();
    const expiry = signer === undefined ? await store.credentialExpiry() : signer.expiresAt;
    return { credentialExpiresAt: expiry?.getTime() ?? null, credentialIdentity: signer?.identity ?? null };
  }

  /**
   * Waits until the phone that holds `routes` acknowledges its media. Only that phone has the call
   * key, so only it can. A hang-up in its desired state always wins: the acknowledgement is read
   * first and the desired state after it, so an ending the phone stated before the bridge's read
   * refuses the call even when its acknowledgement landed later.
   */
  async #waitForPhoneMedia(routes: Pick<CallRoutes, "id" | "callKey">, signal: AbortSignal, attempt?: number): Promise<void> {
    try {
      await this.#pollPhoneMedia(routes, signal, attempt);
    } finally {
      // Read or not, the acknowledgement means nothing once this wait ends; a later call on this
      // link has another call key, so it could never open there.
      this.#track(this.#erase(routes.id, "media"));
    }
  }

  /** {@link #waitForPhoneMedia}'s polls of the phone's acknowledgement and desired state. */
  async #pollPhoneMedia(routes: Pick<CallRoutes, "id" | "callKey">, signal: AbortSignal, attempt: number | undefined): Promise<void> {
    const { store } = this.#opts;
    while (!signal.aborted) {
      const acknowledged = await abortable((async () => {
        const body = await store.getObject(mediaKey(routes.id), MAX_MEDIA_BYTES);
        return body !== null && await opensAsMediaReady(routes.callKey, routes.id, body, attempt);
      })().catch(() => false), signal);
      const desired = await abortable((async () => {
        const body = await store.getObject(controlKey(routes.id), MAX_CONTROL_BYTES);
        return body === null ? null : await openDesiredState(routes.callKey, routes.id, body);
      })().catch(() => null), signal);
      if (desired?.call === "ended") throw new Error("The phone hung up during setup.");
      if (acknowledged) return;
      await delay(this.#timings.mediaPollMs, undefined, { signal });
    }
    signal.throwIfAborted();
  }

  /**
   * Publishes the phone's first status at the moment the bridge commits the call to it, before the
   * laptop's session has closed; the phone keeps its microphone silent until it can open one (see
   * `call-objects.ts`), and the laptop's voice model is muted from the commit, so until it lands
   * nobody hears the user. A failed write is therefore retried every `commitRetryMs` until one
   * lands, `retire` aborts (the call ended or failed) or the service stops. The state is whatever
   * the bridge holds at each attempt; the call's own publications follow once the phone owns the
   * call. The first failure is logged; resolves with whether one was, so the call's own write
   * failures are not logged again.
   */
  async #publishCommitted(p: PendingMailbox, routes: CallRoutes, extensions: StateExtensions, retire: AbortSignal): Promise<boolean> {
    let warned = false;
    while (!this.#stopped) {
      try {
        const change = this.#opts.state();
        const body = await sealMailboxState(routes.callKey, routes.id, {
          ...change, state: visibleState(change.state, "remote-media", extensions), acks: [],
        });
        await this.#opts.store.putObject(statusKey(routes.id), body, "application/octet-stream",
          AbortSignal.timeout(this.#timings.committedStatusPutDeadlineMs));
        return warned;
      } catch (err) {
        if (!warned) {
          const { message: error, cause } = describeMailboxFailure(err);
          this.#emit({
            level: "warn",
            kind: "mailbox.status-write-failed",
            msg: `publishing the committed call to the phone failed: ${error}`,
            ids: { mailbox: p.id },
            data: { error, cause },
          });
          warned = true;
        }
      }
      if (retire.aborted) return warned;
      try {
        await delay(this.#timings.commitRetryMs, undefined, { signal: retire });
      } catch {
        return warned;
      }
    }
    return warned;
  }

  /** Call-time URL lifetime: {@link STATUS_URL_TTL_MS}, cut short to the signing credential's life. */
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
      throw Object.assign(new Error("The storage credentials have expired"), { name: "ExpiredToken" });
    }
    if (remaining < MAILBOX_URL_TTL_MS) {
      const lifetimeS = Math.floor(remaining / 1000);
      this.#emit({
        level: "warn",
        kind: "mailbox.link-shortened",
        msg: `The storage credentials expire at ${expiry.toISOString()}. The phone link is valid for ${String(lifetimeS)}s.`,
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
          const { message: error, cause } = describeMailboxFailure(err);
          this.#emit({
            level: "warn",
            kind: "mailbox.offer-read-failed",
            msg: `reading the offer failed: ${error}`,
            ids: { mailbox: p.id },
            data: { error, cause },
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
      // Nothing reads the offer again, and alongside the link key it would open the call's channel.
      this.#eraseOffer(p.id);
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
    } catch {
      reason = "it could not be opened";
    }
    this.#warnOffer(p, reason, "invalid-object");
    return null;
  }

  /** Logs, once per mailbox, why the object in the offer slot is not a usable offer. */
  #warnOffer(p: PendingMailbox, reason: string, cause: "invalid-object" = "invalid-object"): void {
    if (p.warnedOffer) return;
    p.warnedOffer = true;
    this.#emit({
      level: "warn",
      kind: "mailbox.offer-ignored",
      msg: `ignoring offer because ${reason}`,
      ids: { mailbox: p.id },
      data: { reason, cause },
    });
  }

  /**
   * Seals and uploads the answer: stopping once the bridge has agreed to stop, busy when a phone
   * already holds the call, start-failed when voice setup fails, otherwise the session's SDP.
   * A laptop call is handed over only after the phone has its SDP and establishes media.
   */
  async #answer(p: PendingMailbox, offer: MailboxOffer): Promise<void> {
    const call: PhoneCallRequest = { sdpOffer: offer.sdp, clientId: offer.clientId, userName: offer.user ?? null, standbyCues: offer.standby === true };
    const replyKey = fromBase64Url(offer.replyKey);
    let reservation: ReservedPhoneCall | null = null;
    let clearExpiry: (() => void) | undefined;
    let opening = false;
    // The committed status's publication, once the bridge commits the call to this phone.
    // `settle` resolves once a committed call's status is either the call's own or erased.
    const commitment: { published: Promise<boolean> | null; channel: CallRoutes | null; readonly retire: AbortController; settle: (() => void) | null } = {
      published: null,
      channel: null,
      retire: new AbortController(),
      settle: null,
    };
    const stagedAnswer = { writing: false };
    try {
      if (!p.current()) return;
      if (this.#opts.stopping()) {
        await this.#refuseStopping(p, offer);
        return;
      }
      // Cancelled preparations, and committed calls that have already ended, may still await
      // storage, but no longer own the starting call.
      if ([...this.#preparing.keys()].some((preparation) => !preparation.cancellation.aborted && !this.#endedRegistrations.has(preparation)) || this.#opts.liveCall() === "phone") {
        await this.#refuseBusy(p, offer);
        return;
      }
      // Acceptance already owns the bound session. Reserving synchronously lets the shared
      // Call/bind guard protect it while storage yields, without opening a billed voice session.
      const acceptedOffer = this.#opts.reserveCall(call, p.id);
      if (acceptedOffer === null) {
        await this.#putAnswer(p, { attempt: offer.attempt, to: offer.clientId, outcome: { refused: "start-failed" } });
        return;
      }
      reservation = acceptedOffer;
      const { release, cancellation } = acceptedOffer;
      const cancelExpiry = unrefTimer(release, Math.max(0, Date.parse(p.expiresAt) + this.#timings.offerPollMs - this.#now()));
      const disarm = (): void => {
        cancelExpiry();
        cancellation.removeEventListener("abort", disarm);
      };
      clearExpiry = disarm;
      cancellation.addEventListener("abort", disarm, { once: true });
      this.#preparing.set(acceptedOffer, p.current);
      cancellation.throwIfAborted();
      // Storage must still succeed before an existing laptop call is handed over.
      const prepareRoutes = async () => {
        if (offer.rejoin !== true) {
          return { routes: await this.#callRoutes(p, cancellation), continuation: null };
        }
        const { credentialExpiresAt, credentialIdentity } = await this.#signer();
        const now = this.#now();
        const windowMs = this.#rejoinMinutes * 60_000;
        const lifetime = callRouteLifetime(this.#rejoinMinutes, credentialExpiresAt === null ? null : credentialExpiresAt - now);
        const ttlMs = Math.floor(lifetime / 1000) * 1000;
        if (ttlMs < 1000) throw new Error("The storage credentials have expired.");
        cancellation.throwIfAborted();
        const signed = await this.#signRejoinRoutes(p.id, p.pageVersion, now, now + ttlMs, 1);
        const claim = new RejoinClaim();
        const effectiveMs = Math.max(0, ttlMs - ROUTE_REFRESH_MARGIN_MS);
        if (effectiveMs < windowMs) {
          this.#emit({ level: "warn", kind: "mailbox.rejoin-window-limited",
            msg: `Phone rejoin is limited to ${String(Math.floor(effectiveMs / 1000))} seconds by signed route expiry. Use long-lived credentials such as an IAM user key or Cloudflare R2.`,
            ids: { mailbox: p.id }, data: { effectiveMs } });
        }
        const routes: CallRoutes = {
          id: p.id, callKey: newKey(), statusGetUrl: signed.status, controlPutUrl: signed.control,
          mediaPutUrl: signed.media, rejoin: { claim: claim.proof, routes: signed, windowMs },
        };
        return { routes, continuation: { claim, credentialExpiresAt, credentialIdentity } };
      };
      const { routes, continuation } = await abortable(prepareRoutes(), cancellation);
      // The same projection applies to the committed state and every subsequent heartbeat.
      const extensions: StateExtensions = {
        callDrop: offer.callDrop === true, standby: call.standbyCues, rejoin: routes.rejoin !== undefined,
      };
      // Again after the presign: a `--hang-up` stop agreed meanwhile is still ending the laptop's
      // call, and handing that call over would tell the laptop page it moved to this phone.
      if (this.#opts.stopping()) {
        await this.#refuseStopping(p, offer);
        return;
      }
      if (!p.current()) throw new Error("The binding changed while preparing the phone call.");
      cancellation.throwIfAborted();
      if (this.#opts.liveCall() === "phone") {
        await this.#refuseBusy(p, offer);
        return;
      }
      const uploadAnswer = async (sdp: string, signal?: AbortSignal): Promise<void> => {
        const accepted = await sealClaimantAnswer(replyKey, p.id, offer.attempt, {
          sdp, call: callChannelOf(routes), ...(routes.rejoin === undefined ? {} : { claim: routes.rejoin.claim }),
        });
        signal?.throwIfAborted();
        await this.#putAnswer(p, { attempt: offer.attempt, to: offer.clientId, outcome: { accepted } }, signal);
      };
      disarm();
      opening = true;
      await acceptedOffer.answerOffer((moving) => {
        cancellation.throwIfAborted();
        if (!p.current()) throw new Error("The binding changed while preparing the phone call.");
        this.#preparing.set(acceptedOffer, null);
        commitment.channel = routes;
        const published = this.#publishCommitted(p, routes, extensions, commitment.retire.signal);
        commitment.published = published;
        // Stopping waits until this call's status is the call's own or erased (both paths below), so
        // the bucket is left with no status for a call nothing will end.
        this.#track(new Promise<void>((resolve) => { commitment.settle = resolve; }));
        if (moving) {
          this.#emit({
            level: "info",
            kind: "mailbox.handing-over",
            msg: "closing the laptop voice session for phone handover",
            ids: { mailbox: p.id },
            data: {},
          });
        }
      }, async (sdp, signal) => {
        stagedAnswer.writing = true;
        const write = uploadAnswer(sdp, signal).finally(() => { stagedAnswer.writing = false; });
        await abortable(write, signal);
        await this.#waitForPhoneMedia(routes, signal);
      });
      opening = false;
      // The phone owns the call: from here the call's own publications, heartbeat included, keep
      // trying, and they must not be overtaken by the committed status's last attempt. A call
      // ending while that attempt lands is this one.
      commitment.retire.abort();
      const registering = {
        id: p.id, reservation: acceptedOffer, ended: null as RejoinDisposition | null, finalState: null as StateChange | null, retire: commitment.retire,
      };
      this.#registering = registering;
      let warnedWrite: boolean;
      try {
        warnedWrite = await commitment.published ?? false;
      } finally {
        if (this.#registering === registering) this.#registering = null;
      }
      this.#preparing.delete(reservation);
      if (this.#stopped) {
        // Nothing will keep or erase this call's status now.
        if (routes.rejoin !== undefined) await this.#writeDisposition(routes, registering.ended ?? "ended");
        await this.#erase(p.id, "status");
        commitment.settle?.();
        return;
      }
      this.#answeredMailboxId = p.id;
      reservation.answerWritten();
      this.#emit({
        level: "info",
        kind: "mailbox.answered",
        msg: `answered offer from ${call.clientId}`,
        ids: { mailbox: p.id, surface: call.clientId },
        data: {},
      });
      this.#startRemote(p, extensions, routes, warnedWrite, call, continuation, registering.finalState);
      // An ending the bridge reported before the objects started is published to the phone now.
      if (registering.ended !== null) this.noteCallEnded(registering.ended);
    } catch (err) {
      if (commitment.published !== null) {
        // A phone told it held the call needs the terminal disposition even after status is gone.
        commitment.retire.abort();
        const ending = commitment.channel?.rejoin === undefined ? undefined : this.#writeDisposition(commitment.channel, "ended");
        await Promise.all([commitment.published, ending]);
        await this.#erase(p.id, "status");
        commitment.settle?.();
      }
      // A stop agreed while this offer was being answered rejects the session: tell the phone why
      // rather than leaving it to wait out its answer timeout.
      if (this.#opts.stopping() && !stagedAnswer.writing) {
        await this.#refuseStopping(p, offer).catch(() => undefined);
        return;
      }
      const { message: error, cause } = describeMailboxFailure(err);
      this.#emit({
        level: "error",
        kind: "mailbox.answer-failed",
        msg: `answering the offer failed: ${error}`,
        ids: { mailbox: p.id },
        data: { error, cause },
      });
      const expired = reservation?.cancellation.reason === err && err instanceof DOMException && err.name === "TimeoutError";
      // Releasing an offer whose binding ended leaves its phone waiting unless this says so.
      if (reservation !== null && (opening || expired || !p.current())) {
        reservation.release();
        this.#preparing.delete(reservation);
        reservation = null;
        // A cancelled PUT can still reach storage. Avoid competing with an unsettled answer.
        if (stagedAnswer.writing) return;
        // The deadline releases the call, but the phone can learn why only if this write
        // completes. It may be waiting on the same credentials as call-channel preparation.
        try {
          await this.#putAnswer(p, { attempt: offer.attempt, to: offer.clientId, outcome: { refused: "start-failed" } });
        } catch (err) {
          const { message: error, cause } = describeMailboxFailure(err);
          this.#emit({
            level: "error",
            kind: "mailbox.answer-upload-failed",
            msg: `uploading the failed-start refusal failed: ${error}`,
            ids: { mailbox: p.id },
            data: { error, cause },
          });
        }
      }
    } finally {
      commitment.settle?.();
      clearExpiry?.();
      if (reservation !== null) {
        this.#preparing.delete(reservation);
        reservation.release();
      }
      this.#changed();
    }
  }

  /** A second phone cannot displace one whose accepted offer is starting or already live. */
  async #refuseBusy(p: PendingMailbox, offer: MailboxOffer): Promise<void> {
    await this.#putAnswer(p, { attempt: offer.attempt, to: offer.clientId, outcome: { refused: "busy" } });
    this.#emit({
      level: "info",
      kind: "mailbox.answered-busy",
      msg: "answered busy; a phone already holds or is starting the call",
      ids: { mailbox: p.id },
      data: {},
    });
  }

  /** Seals the `stopping` refusal for the phone whose offer arrived once the bridge agreed to stop. */
  async #refuseStopping(p: PendingMailbox, offer: MailboxOffer): Promise<void> {
    await this.#putAnswer(p, { attempt: offer.attempt, to: offer.clientId, outcome: { refused: "stopping" } });
    this.#emit({
      level: "info",
      kind: "mailbox.answered-stopping",
      msg: "refused the offer; the bridge is stopping",
      ids: { mailbox: p.id },
      data: {},
    });
  }

  /**
   * Seals the outer answer under the link key; any secret in it (the SDP, the call's channel) is
   * already sealed to the phone that asked.
   */
  async #putAnswer(p: PendingMailbox, answer: MailboxAnswer, signal?: AbortSignal): Promise<void> {
    const body = await seal(p.key, answerAad(p.id), JSON.stringify(answer));
    signal?.throwIfAborted();
    await this.#opts.store.putObject(answerKey(p.id), body, "application/octet-stream", signal);
  }

  /**
   * Whether a phone invitation is outstanding: a link not yet used, or an offer being prepared
   * from one. Moving the binding would retire it, so an agent's `ready` leaves the bridge alone
   * while this holds. A committed call that has already ended, with its ending captured, holds
   * nothing: its last status upload may still be settling, but it publishes only that ending.
   */
  holdsInvitation(): boolean {
    if (this.#pending !== null && !this.#pending.closed) return true;
    return [...this.#preparing.keys()].some((reservation) => !this.#endedRegistrations.has(reservation));
  }

  /** Puts the cancelled notice where a phone opening the retired link reads it. Never throws. */
  async #tellRetired(pending: PendingMailbox): Promise<void> {
    try {
      await this.#putAnswer(pending, { cancelled: true });
    } catch (err) {
      const { message: error, cause } = describeMailboxFailure(err);
      this.#emit({
        level: "warn",
        kind: "mailbox.answer-upload-failed",
        msg: `telling the phone its link was retired failed: ${error}`,
        ids: { mailbox: pending.id },
        data: { error, cause },
      });
    }
  }

  /**
   * Retires invitations and releases uncommitted offers whose issuing binding ended, so a link
   * never carries a call into a session other than the one it was made for.
   */
  retireInvalidInvitation(): void {
    const pending = this.#pending;
    if (pending !== null && !pending.current()) {
      this.#close(pending);
      // The link is already dead here; the notice only spares a phone that opens it a long wait.
      if (!this.#opts.stopping()) this.#track(this.#tellRetired(pending));
    }
    for (const [reservation, current] of this.#preparing) {
      if (current !== null && !current()) {
        this.#preparing.delete(reservation);
        reservation.release();
      }
    }
  }

  /**
   * Stops a mailbox's timers and, if it is the pending one, clears it and notifies `onChanged` so
   * the UI never keeps showing a link nothing polls any more (e.g. when a re-mint then fails).
   * Idempotent.
   */
  #close(p: PendingMailbox | null, notify = true): void {
    if (!p) return;
    p.closed = true;
    clearInterval(p.poll);
    p.expiry?.();
    if (this.#pending === p) {
      this.#pending = null;
      if (notify) this.#changed();
    }
  }

  #changed(): void {
    this.#opts.onChanged?.();
  }

  #emit<K extends EventKind>(event: Omit<EmitInput<K>, "src">): void {
    this.#opts.emit?.({ ...event, src: "mailbox" });
  }
}
