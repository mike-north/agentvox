/**
 * The page's mute control. The device holding the mic is authoritative for its own mic: a press
 * mutes or unmutes the mic at once, in both directions, and syncs the new value to the bridge in
 * the background, retried until the bridge has recorded it. The bridge records a mute from the
 * surface holding the call and never reverts it; a mute set from another surface (the band) reaches this mic through
 * the bridge's confirmed state. A bridge that refuses the mute outright ends the sync instead: the
 * button then shows the mute the bridge holds, and a later press tries again.
 *
 * Invariants:
 *  - only a press, or a confirmed state the rules below accept, ever calls `applyToMic`; nothing
 *    that happens to a sync (slow, failed, thrown) does; a refusal ends the sync and only then
 *    brings the mic to the bridge's confirmed state;
 *  - a sync has landed once its ack has arrived and a confirmed state at the ack's `rev` or later
 *    has arrived, in either order; `view().syncing` is true exactly while one is outstanding,
 *    which drives the button's syncing cue;
 *  - a newer press supersedes an older sync: its pending retry is cancelled and its ack ignored.
 *
 * DOM-free and transport-free, so the rules are unit tested; the page feeds it confirmed states
 * and supplies the mic and the command sender.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Decided": mute)
 */

import type { RejectReason } from "@agtvox/contracts";

/** How long to wait before each retry of a failed sync; the last delay repeats. */
export const DEFAULT_MUTE_RETRY_DELAYS_MS: readonly number[] = [500, 1000, 2000, 5000];

/**
 * What one sync attempt came to: acked at a state revision, or not applied. A failure is either a
 * `refused` one (the bridge answered and will not record this mute, so asking again changes
 * nothing) or an `undelivered` one (no answer worth trusting: the link dropped, the bridge
 * restarted, or it hit a transient fault), which is worth asking again.
 */
export type MuteSyncResult =
  | { readonly ok: true; readonly rev: number }
  | { readonly ok: false; readonly kind: "refused" | "undelivered" };

/** Why a mute command came back unanswered: the bridge's reason, or a restart that outdated it. */
export type MuteFailureReason = RejectReason | "bridge-restarted";

/**
 * Whether a failed mute command is worth asking again, by the reason it failed. Written as a
 * table over every reason so that a new one fails to compile until its kind is decided.
 * `failed` (an upstream fault) and `bridge-restarted` (the command belonged to a run that is
 * gone) say nothing about the next attempt; every other reason is the bridge's standing answer.
 */
const MUTE_FAILURE_KINDS: Record<MuteFailureReason, "refused" | "undelivered"> = {
  "unknown-command": "refused",
  "invalid-args": "refused",
  "not-allowed": "refused",
  "not-allowed-now": "refused",
  superseded: "refused",
  unavailable: "refused",
  failed: "undelivered",
  "bridge-restarted": "undelivered",
};

/** The kind of failure a mute command that came back with `reason` is. */
export function muteSyncFailureKind(reason: MuteFailureReason): "refused" | "undelivered" {
  return MUTE_FAILURE_KINDS[reason];
}

export interface MuteControlDeps {
  /** Mutes or unmutes the device's mic track. */
  readonly applyToMic: (muted: boolean) => void;
  /** Sends `call.setMuted { muted }` to the bridge; resolves with its outcome. */
  readonly sendCommand: (muted: boolean) => Promise<MuteSyncResult>;
  /** Schedules `fn` after `ms`; returns a cancel function. `setTimeout` when omitted. */
  readonly setTimer?: (fn: () => void, ms: number) => () => void;
  readonly retryDelaysMs?: readonly number[];
}

/** What the mute button shows: the device's mute, and whether the bridge has yet to record it. */
export interface MuteView {
  readonly muted: boolean;
  readonly syncing: boolean;
}

/** One press's background sync to the bridge. */
interface OutstandingSync {
  /** The revision the bridge acked it at; null until acked. */
  ackRev: number | null;
  /** How many attempts have failed, which picks the next retry delay. */
  failures: number;
  /** Cancels the waiting retry; null when none waits. */
  cancelRetry: (() => void) | null;
}

function defaultSetTimer(fn: () => void, ms: number): () => void {
  const handle = setTimeout(fn, ms);
  return () => {
    clearTimeout(handle);
  };
}

export class MuteControl {
  readonly #applyToMic: (muted: boolean) => void;
  readonly #sendCommand: (muted: boolean) => Promise<MuteSyncResult>;
  readonly #setTimer: (fn: () => void, ms: number) => () => void;
  readonly #retryDelaysMs: readonly number[];
  /** The device's mute, which the mic reflects. */
  #muted = false;
  /** The latest press's sync until it lands; null when the bridge has recorded the device's value. */
  #sync: OutstandingSync | null = null;
  /** The latest confirmed state the bridge sent. */
  #confirmed: { readonly muted: boolean; readonly rev: number } | null = null;

  constructor(deps: MuteControlDeps) {
    this.#applyToMic = deps.applyToMic;
    this.#sendCommand = deps.sendCommand;
    this.#setTimer = deps.setTimer ?? defaultSetTimer;
    const delays = deps.retryDelaysMs ?? DEFAULT_MUTE_RETRY_DELAYS_MS;
    this.#retryDelaysMs = delays.length > 0 ? delays : DEFAULT_MUTE_RETRY_DELAYS_MS;
  }

  /** The user pressed the mute button: flip the mic now, then sync in the background. */
  press(): void {
    this.#muted = !this.#muted;
    this.#applyToMic(this.#muted);
    this.#sync?.cancelRetry?.();
    const sync: OutstandingSync = { ackRev: null, failures: 0, cancelRetry: null };
    this.#sync = sync;
    this.#attempt(sync);
  }

  /** The bridge's confirmed state says the call's mute is `muted` at revision `rev`. */
  onConfirmedState(muted: boolean, rev: number): void {
    this.#confirmed = { muted, rev };
    const sync = this.#sync;
    if (sync === null) {
      this.#applyRemoteChange(muted);
      return;
    }
    this.#stateWhileSyncing(sync, rev);
  }

  view(): MuteView {
    return { muted: this.#muted, syncing: this.#sync !== null };
  }

  /** The call ended or its media moved: stop syncing and forget the outstanding press. */
  reset(): void {
    this.#sync?.cancelRetry?.();
    this.#sync = null;
  }

  /** Sends the device's current value for `sync`, and handles what comes back. */
  #attempt(sync: OutstandingSync): void {
    let pending: Promise<MuteSyncResult>;
    try {
      pending = this.#sendCommand(this.#muted);
    } catch {
      this.#onResult(sync, { ok: false, kind: "undelivered" });
      return;
    }
    pending.then(
      (result) => {
        this.#onResult(sync, result);
      },
      () => {
        this.#onResult(sync, { ok: false, kind: "undelivered" });
      },
    );
  }

  #onResult(sync: OutstandingSync, result: MuteSyncResult): void {
    // A newer press, or a reset, has superseded this sync.
    if (this.#sync !== sync) return;
    if (result.ok) {
      sync.ackRev = result.rev;
      if (this.#confirmed !== null && this.#confirmed.rev >= result.rev) this.#land(sync);
      return;
    }
    if (result.kind === "refused") {
      // Asking again cannot change the answer: stop, and show what the bridge actually holds.
      this.#sync = null;
      if (this.#confirmed !== null) this.#applyRemoteChange(this.#confirmed.muted);
      return;
    }
    const delay = this.#retryDelaysMs[Math.min(sync.failures, this.#retryDelaysMs.length - 1)] ?? 0;
    sync.failures += 1;
    sync.cancelRetry = this.#setTimer(() => {
      sync.cancelRetry = null;
      if (this.#sync === sync) this.#attempt(sync);
    }, delay);
  }

  /**
   * A device press wins while its sync is outstanding: a confirmed state that arrives meanwhile is
   * recorded, never applied to the mic, so neither a state that left the bridge before the press
   * reached it nor a mute from another surface that raced the press can undo the press. The state
   * only tells whether the sync has landed.
   */
  #stateWhileSyncing(sync: OutstandingSync, rev: number): void {
    if (sync.ackRev !== null && rev >= sync.ackRev) this.#land(sync);
  }

  /**
   * The bridge has recorded the device's press. Only a confirmed state newer than the ack can
   * differ from the press, and since the bridge never reverts the holder's press, that difference
   * is another surface's later change, applied now.
   */
  #land(sync: OutstandingSync): void {
    this.#sync = null;
    const confirmed = this.#confirmed;
    if (confirmed !== null && sync.ackRev !== null && confirmed.rev > sync.ackRev) {
      this.#applyRemoteChange(confirmed.muted);
    }
  }

  /** Applies a mute set from another surface through the bridge, when it differs from the mic. */
  #applyRemoteChange(muted: boolean): void {
    if (muted === this.#muted) return;
    this.#muted = muted;
    this.#applyToMic(muted);
  }
}
