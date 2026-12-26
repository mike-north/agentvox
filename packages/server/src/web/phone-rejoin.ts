/**
 * Runs the phone's sealed continuation handshake and follows route revisions. The previous
 * proof stays authoritative until status confirms the replacement attempt committed. The
 * page owns capture and retry scheduling, and the bridge decides whether a call can continue.
 */
import type { MailboxState } from "../mailbox/call-objects.js";
import { openMailboxState, sealDesiredState, sealMediaReady } from "../mailbox/call-objects.js";
import { fromBase64Url, newKey, toBase64Url } from "../mailbox/crypto.js";
import type { CallRoutes } from "../mailbox/link.js";
import { PHONE_COMMIT_WAIT_MS, PHONE_SETUP_BUDGET_MS, ROUTE_REFRESH_MARGIN_MS } from "../mailbox/link.js";
import type { PhoneTransition, RejoinReason, RejoinRefusal, RejoinResponse } from "../mailbox/rejoin-wire.js";
import { openRejoinAnswer, openRejoinResponse, sealRejoinOffer } from "../mailbox/rejoin-wire.js";
import { MailboxConnection } from "./mailbox-connection.js";
import type { RejoinEntry, RejoinStore } from "./rejoin-store.js";
import type { BridgeFollower, SdpExchangeAnswer } from "./transport-types.js";

/** A definite mailbox disposition can stop retries and delete the tab's credential. */
export class PhoneRejoinEnded extends Error {}

/** The configured policy, expressed in the phone's ending notice. */
function expired(windowMs: number): string {
  return `The call ended: you were disconnected for longer than the available rejoin window (up to ${String(windowMs / 60_000)} minutes).`;
}

/** Provider expiry ends the call even while the phone still holds a valid continuity proof. */
const VOICE_EXPIRED = "The voice session expired. Ask the laptop for a fresh remote link.";

function refused(reason: RejoinRefusal, windowMs: number, continued?: true): string {
  if (continued === true) return "The call continued elsewhere.";
  switch (reason) {
    case "expired": return expired(windowMs);
    case "revoked": return "The call was ended from the laptop.";
    case "ended": return "The call ended.";
    case "voice-expired": return VOICE_EXPIRED;
    case "bad-claim": return "This phone can no longer rejoin the call.";
    case "busy": return "The laptop is already starting a call.";
    case "failed-start": return "The laptop couldn't restart the phone call.";
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal.aborted) done();
    else signal.addEventListener("abort", done, { once: true });
  });
}

/** Maintains one claimant channel through successive peers and reloads. */
export class PhoneRejoin {
  readonly #store: RejoinStore;
  readonly #present: (status: MailboxState) => void;
  /** Checks the pinned page origin and path before adopting its address for reload. */
  readonly #adoptPage: (page: URL) => boolean;
  readonly #elapsedFrom = performance.now();
  readonly #transitions: PhoneTransition[] = [];
  #seq = 0;

  constructor(store: RejoinStore, present: (status: MailboxState) => void, adoptPage: (page: URL) => boolean) {
    this.#store = store;
    this.#present = present;
    this.#adoptPage = adoptPage;
    this.#seq = store.entry?.seq ?? 0;
  }

  get entry(): RejoinEntry | null {
    return this.#store.entry;
  }

  /** The initial SDP answer is authoritative only once the bridge commits phone ownership. */
  joined(call: CallRoutes): void {
    const continuity = call.rejoin;
    if (continuity === undefined) return;
    const { claim, routes, windowMs } = continuity;
    this.#save({
      id: call.id, key: toBase64Url(call.callKey), claim, routes, windowMs,
      rejoinUntil: Math.min(Date.now() + windowMs, routes.expiresAt - ROUTE_REFRESH_MARGIN_MS), attempt: 0, seq: this.#seq,
    });
  }

  clear(): void {
    this.#store.clear();
  }

  /** States the handset's final intent even if the bridge has already stopped reading control. */
  async noteEnded(muted: boolean): Promise<void> {
    const entry = this.entry;
    if (entry === null || entry.windowMs === 0) return;
    const seq = this.#nextSeq();
    try {
      const body = await sealDesiredState(fromBase64Url(entry.key), entry.id, {
        seq, call: "ended", muted, microphoneLost: false, routesRevision: entry.routes.revision,
      });
      await fetch(entry.routes.control, {
        method: "PUT", keepalive: true, signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/octet-stream" }, body: body.slice(),
      });
    } catch {
      // The tab can release the microphone even when it cannot reach the mailbox.
    }
  }

  /** Reads the call-wide ending before a recovering tab needs to open capture. */
  async finalDisposition(signal: AbortSignal): Promise<string | null> {
    const entry = this.entry;
    if (entry === null) return null;
    const response = await this.#readResponse(entry, fromBase64Url(entry.key), signal);
    return response?.attempt === 0 && "refused" in response.outcome
      ? refused(response.outcome.refused, entry.windowMs, response.outcome.continued) : null;
  }

  #nextSeq(): number {
    this.#seq += 1;
    const entry = this.entry;
    if (entry !== null) this.#store.save({ ...entry, seq: this.#seq });
    return this.#seq;
  }

  /** Records bounded browser observations without microphone or page contents. */
  record(source: PhoneTransition["source"], state: PhoneTransition["state"]): void {
    const previous = this.#transitions.findLast((entry) => entry.source === source);
    if (previous?.state === state) return;
    this.#transitions.push({ source, state, ms: Math.round(performance.now() - this.#elapsedFrom) });
    if (this.#transitions.length > 12) this.#transitions.shift();
  }

  /** Reload already has a sealed call channel and never returns to the invitation slots. */
  channel(): CallRoutes | null {
    const entry = this.entry;
    return entry === null ? null : {
      id: entry.id, callKey: fromBase64Url(entry.key), statusGetUrl: entry.routes.status,
      controlPutUrl: entry.routes.control, mediaPutUrl: entry.routes.media,
      rejoin: { claim: entry.claim, routes: entry.routes, windowMs: entry.windowMs },
    };
  }

  connection(call: CallRoutes, follower: BridgeFollower, fetchFn?: typeof fetch): MailboxConnection {
    return new MailboxConnection({
      call, ...follower, ...(fetchFn === undefined ? {} : { fetchFn }),
      onPublication: (status) => {
        this.#updateFrom(status);
        this.#present(status);
      },
      nextSeq: () => this.#nextSeq(),
    });
  }

  /** Negotiates one fresh peer, then keeps its microphone silent until that attempt commits. */
  async exchange(sdp: string, reason: RejoinReason, signal: AbortSignal): Promise<SdpExchangeAnswer> {
    const initial = this.#requireEntry();
    const callKey = fromBase64Url(initial.key);
    if (initial.pending !== undefined) {
      // A reload can interrupt the only page read that would observe the rotated proof commit.
      const status = await this.#readStatus(initial, callKey, signal);
      if (status !== null) {
        this.#checkEnded(status);
        this.#updateFrom(status);
      }
      if (this.entry?.pending !== undefined) {
        const response = await this.#readResponse(initial, callKey, signal);
        if (response === null || (response.attempt !== 0 && response.attempt !== initial.pending.attempt) || !("refused" in response.outcome)) {
          throw new Error("Waiting for the previous rejoin.");
        }
        throw this.#refusal(response.outcome, initial.windowMs);
      }
    }
    const entry = this.#requireEntry();
    const attempt = entry.attempt + 1;
    const replyKey = newKey();
    this.#store.save({ ...entry, attempt });
    const request = await sealRejoinOffer(callKey, entry.id, {
      attempt, sdp, reason, claim: entry.claim, replyKey: toBase64Url(replyKey), transitions: [...this.#transitions],
    });
    const uploaded = await fetch(entry.routes.rejoin, {
      method: "PUT", headers: { "content-type": "application/octet-stream" }, body: request.slice(),
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (!uploaded.ok) throw new Error("Still waiting for the laptop.");
    const waiting = AbortSignal.any([signal, AbortSignal.timeout(PHONE_SETUP_BUDGET_MS)]);
    while (!waiting.aborted) {
      const response = await this.#readResponse(this.#requireEntry(), callKey, waiting);
      if (response?.attempt === attempt || response?.attempt === 0) {
        if ("refused" in response.outcome) throw this.#refusal(response.outcome, entry.windowMs);
        const accepted = await openRejoinAnswer(replyKey, entry.id, attempt, response.outcome.accepted);
        return {
          sdp: accepted.sdp,
          claimCall: async (acknowledging) => {
            this.#store.save({ ...this.#requireEntry(), pending: { attempt, claim: accepted.claim } });
            acknowledging(PHONE_COMMIT_WAIT_MS);
            await this.#commit(callKey, attempt, signal);
          },
        };
      }
      await pause(1000, waiting);
    }
    waiting.throwIfAborted();
    throw new Error("The replacement call has no answer.");
  }

  async #commit(key: Uint8Array, attempt: number, signal: AbortSignal): Promise<void> {
    const { id } = this.#requireEntry();
    const bytes = await sealMediaReady(key, id, attempt);
    let sent = false;
    while (!signal.aborted) {
      const entry = this.#requireEntry();
      if (!sent) {
        const response = await fetch(entry.routes.media, {
          method: "PUT", headers: { "content-type": "application/octet-stream" }, body: bytes.slice(),
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        }).catch(() => null);
        sent = response?.ok === true;
      }
      const status = await this.#readStatus(entry, key, signal);
      signal.throwIfAborted();
      if (status !== null) {
        this.#checkEnded(status);
        this.#updateFrom(status);
        if (status.rejoinAttempt === attempt && status.state.call.phase === "live") {
          this.#present(status);
          return;
        }
      }
      const response = await this.#readResponse(entry, key, signal);
      if ((response?.attempt === attempt || response?.attempt === 0) && "refused" in response.outcome) {
        throw this.#refusal(response.outcome, entry.windowMs);
      }
      await pause(250, signal);
    }
    signal.throwIfAborted();
  }

  /** A failed attempt leaves the prior proof usable. A final refusal retires this tab's entry. */
  #refusal(outcome: Extract<RejoinResponse["outcome"], { refused: RejoinRefusal }>, windowMs: number): Error {
    const message = refused(outcome.refused, windowMs, outcome.continued);
    if (outcome.refused !== "busy" && outcome.refused !== "failed-start") return new PhoneRejoinEnded(message);
    const entry = this.entry;
    if (entry?.pending !== undefined) this.#store.save({ ...entry, pending: undefined });
    return new Error(message);
  }

  async #readStatus(entry: RejoinEntry, key: Uint8Array, signal: AbortSignal): Promise<MailboxState | null> {
    const body = await this.#read(entry.routes.status, signal);
    return body === null ? null : openMailboxState(key, entry.id, body).catch(() => null);
  }

  async #readResponse(entry: RejoinEntry, key: Uint8Array, signal: AbortSignal) {
    const body = await this.#read(entry.routes.rejoinAnswer, signal);
    return body === null ? null : openRejoinResponse(key, entry.id, body).catch(() => null);
  }

  async #read(url: string, signal: AbortSignal): Promise<Uint8Array | null> {
    try {
      const res = await fetch(url, { cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
      return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
    } catch {
      return null;
    }
  }

  #requireEntry(): RejoinEntry {
    const entry = this.entry;
    if (entry === null || Date.now() >= entry.rejoinUntil) throw new PhoneRejoinEnded(expired(entry?.windowMs ?? 0));
    return entry;
  }

  #checkEnded(status: MailboxState): void {
    const message = this.ending(status);
    if (message !== null) throw new PhoneRejoinEnded(message);
  }

  /** Shows the terminal disposition without depending on the replacement peer's data channel. */
  ending(status: MailboxState): string | null {
    const ending = status.rejoinEnded;
    if (ending === "continued") return refused("revoked", 0, true);
    if (ending !== undefined) return refused(ending, this.entry?.windowMs ?? 0);
    return status.state.call.phase === "idle" ? "The call ended." : null;
  }

  #updateFrom(status: MailboxState): void {
    const entry = this.entry;
    if (entry === null || this.ending(status) !== null) return;
    const routes = status.routes !== undefined && status.routes.revision > entry.routes.revision ? status.routes : entry.routes;
    const pending = entry.pending;
    const confirmed = pending !== undefined && status.rejoinAttempt === pending.attempt;
    const until = status.state.call.rejoinUntil ??
      (status.state.call.phase === "live" && (confirmed || !this.reconnecting) ? Date.now() + entry.windowMs : entry.rejoinUntil);
    this.#save({
      ...entry, claim: confirmed ? pending.claim : entry.claim, pending: confirmed ? undefined : pending,
      routes, rejoinUntil: Math.min(until, routes.expiresAt - ROUTE_REFRESH_MARGIN_MS),
    });
  }

  /** During an outage live-looking heartbeats can still belong to the old peer. */
  reconnecting = false;

  #save(entry: RejoinEntry): void {
    if (this.#adoptPage(new URL(entry.routes.page))) this.#store.save(entry);
  }
}
