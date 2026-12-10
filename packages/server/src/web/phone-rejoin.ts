/** Phone-side continuation handshake, diagnostics and signed route turnover, independent of media. */
import type { MailboxState } from "../mailbox/call-objects.js";
import { openMailboxState, sealMediaReady } from "../mailbox/call-objects.js";
import { fromBase64Url, newKey, toBase64Url } from "../mailbox/crypto.js";
import type { CallRoutes } from "../mailbox/link.js";
import { PHONE_COMMIT_WAIT_MS, PHONE_SETUP_BUDGET_MS } from "../mailbox/link.js";
import type { PhoneTransition, RejoinReason, RejoinRefusal } from "../mailbox/rejoin-wire.js";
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

function refused(reason: RejoinRefusal, windowMs: number, continued?: true): string {
  if (continued === true) return "The call continued elsewhere.";
  switch (reason) {
    case "expired": return expired(windowMs);
    case "revoked": return "The call was ended from the laptop.";
    case "ended": return "The call ended.";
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
  readonly #elapsedFrom = performance.now();
  readonly #transitions: PhoneTransition[] = [];
  #seq = 0;

  constructor(store: RejoinStore, present: (status: MailboxState) => void) {
    this.#store = store;
    this.#present = present;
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
      rejoinUntil: Math.min(Date.now() + windowMs, routes.expiresAt), attempt: 0, seq: this.#seq,
    });
  }

  clear(): void {
    this.#store.clear();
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
      nextSeq: () => {
        this.#seq += 1;
        const entry = this.entry;
        if (entry !== null) this.#store.save({ ...entry, seq: this.#seq });
        return this.#seq;
      },
    });
  }

  /** Negotiates one fresh peer, then keeps its microphone silent until that attempt commits. */
  async exchange(sdp: string, reason: RejoinReason, signal: AbortSignal): Promise<SdpExchangeAnswer> {
    const initial = this.#requireEntry();
    const callKey = fromBase64Url(initial.key);
    if (initial.pending !== undefined) {
      // A reload can interrupt the only page read that would observe the rotated proof commit.
      const status = await this.#readStatus(initial, callKey, signal);
      if (status === null) throw new Error("Waiting for the previous rejoin.");
      this.#updateFrom(status);
      this.#checkEnded(status);
      if (this.entry?.pending !== undefined) {
        const response = await this.#readResponse(initial, callKey, signal);
        if (response === null || (response.attempt !== 0 && response.attempt !== initial.pending.attempt) || !("refused" in response.outcome)) {
          throw new Error("Waiting for the previous rejoin.");
        }
        throw new PhoneRejoinEnded(refused(response.outcome.refused, initial.windowMs, response.outcome.continued));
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
        if ("refused" in response.outcome) throw new PhoneRejoinEnded(refused(response.outcome.refused, entry.windowMs, response.outcome.continued));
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
        throw new PhoneRejoinEnded(refused(response.outcome.refused, entry.windowMs, response.outcome.continued));
      }
      await pause(250, signal);
    }
    signal.throwIfAborted();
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
    switch (status.rejoinEnded) {
      case "expired": return expired(this.entry?.windowMs ?? 0);
      case "continued": return "The call continued elsewhere.";
      case "revoked": return "The call was ended from the laptop.";
      case "ended": return "The call ended.";
      default: return status.state.call.phase === "idle" ? "The call ended." : null;
    }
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
      routes, rejoinUntil: Math.min(until, routes.expiresAt),
    });
  }

  /** During an outage live-looking heartbeats can still belong to the old peer. */
  reconnecting = false;

  #save(entry: RejoinEntry): void {
    const page = new URL(entry.routes.page);
    if (page.origin !== location.origin || page.pathname !== location.pathname || page.hash !== "") return;
    this.#store.save(entry);
    if (page.href !== location.href) {
      try {
        history.replaceState(null, "", page.href);
      } catch {
        // A restricted history context can still use the active phone channel.
      }
    }
  }
}
