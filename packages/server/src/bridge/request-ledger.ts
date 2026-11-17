/**
 * The per-request delivery ledger: the one record of every spoken request the bridge has handed
 * to the agent, its delivery state, the turn that took it up, and how it ended.
 *
 * Responsible for the state machine and the history only. It owns no timers and knows no agent or
 * transport: the router decides when a confirmation window opens, renews or fires, and gives the
 * ledger the handle that cancels it, so a window can never outlive its request or be cancelled
 * behind the ledger's back. Adapters report what happened; the ledger decides whether that is a
 * legal step.
 *
 * Invariants:
 *  - Progress is `queued → delivered → taken-up → answered`; `undelivered` is terminal from any
 *    nonterminal state. Requests queue, and none is ever superseded by a later one.
 *  - `unfinished` is terminal from `taken-up` only: the agent had the request, then its session
 *    went away before the turn ended, so it may not have finished. It is never `undelivered`.
 *  - `stopped-following` is terminal from `delivered` or `taken-up`: the agent has the request
 *    (it took it up, or its adapter could not take back a request already handed over), but the
 *    bridge no longer follows it (a re-bind, or an unstarted claim exhausted its bound), so
 *    it will see no answer. It is never `undelivered`, which means the request did not reach the
 *    session. It is the bridge's own
 *    bookkeeping: no surface is shown it, so it is not one of the contract's delivery states.
 *  - Only a started turn answers: `answer` needs `taken-up`, so a `say` or a delivery report can
 *    never end a request that the agent has not started on.
 *  - A terminal request cannot change, and a late report cannot move a request backward. Every
 *    transition but `queue` answers false instead of throwing, so a late or duplicate report is
 *    harmless; `queue` throws for an id already in flight or in history, since that is a bug in
 *    the caller.
 *  - Ending a request cancels its window, removes it from the in-flight set and appends it to a
 *    bounded history, oldest first.
 *  - Records handed out are frozen copies of durable state. The window handle stays on the
 *    ledger's private entry; no returned record or callback argument carries it.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md ("Task 26")
 */
import type { DeliveryState, EndedDelivery } from "@agtvox/contracts";

/**
 * Every state the ledger records: the contract's delivery states and endings, which surfaces are
 * shown, plus `stopped-following`, the bridge-only ending of a request it stopped following once
 * the agent had it.
 */
export type RequestState = DeliveryState | EndedDelivery | "stopped-following";

/** The states a request ends in; once in one, it never changes. */
export type EndedState = "answered" | "undelivered" | "unfinished" | "stopped-following";

/** How many ended requests the ledger remembers, unless configured otherwise. */
export const DEFAULT_HISTORY_LIMIT = 50;

/** One step of a request's delivery, and when (epoch milliseconds from the ledger's clock) it happened. */
export interface RequestTransition {
  readonly state: RequestState;
  readonly at: number;
}

/**
 * What the ledger reports about a request, read-only.
 *  - `handedOverAt`: when the request was queued, the moment the bridge took it from the voice model.
 *  - `transitions`: every step so far, first to last, beginning with `queued`.
 *  - `turn`: the agent turn that took the request up, or null before that.
 */
export interface RequestRecord {
  readonly id: string;
  readonly state: RequestState;
  readonly handedOverAt: number;
  readonly transitions: readonly RequestTransition[];
  readonly turn: number | null;
}

/** A cancel handle for a confirmation window the router owns. */
export interface WindowHandle {
  cancel(): void;
}

export interface RequestLedgerOptions {
  /** The clock, in epoch milliseconds. */
  readonly now?: () => number;
  /** How many ended requests to keep; the oldest fall out first. */
  readonly historyLimit?: number;
  /** Called once per transition, after the ledger's state is updated. */
  readonly onTransition?: (record: RequestRecord, transition: RequestTransition) => void;
}

/** The ledger's mutable entry for one request; never leaves the module. */
interface Entry {
  readonly id: string;
  state: RequestState;
  readonly handedOverAt: number;
  readonly transitions: RequestTransition[];
  turn: number | null;
  window: WindowHandle | null;
  /** Order in which requests were taken up, to tell which of a turn's requests came last. */
  takenUpSeq: number;
}

/** The ledger of spoken requests: in flight in hand-over order, then a bounded history. */
export class RequestLedger {
  readonly #now: () => number;
  readonly #historyLimit: number;
  readonly #onTransition: ((record: RequestRecord, transition: RequestTransition) => void) | undefined;
  /** Insertion-ordered: hand-over order. */
  readonly #inFlight = new Map<string, Entry>();
  readonly #history: Entry[] = [];
  #takenUpCount = 0;

  constructor(options: RequestLedgerOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#historyLimit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    this.#onTransition = options.onTransition;
  }

  /** Records a new request as `queued`. Throws when `id` is already in flight or in history. */
  queue(id: string): RequestRecord {
    if (this.#inFlight.has(id) || this.#history.some((e) => e.id === id)) {
      throw new Error(`request ${id} is already in the ledger`);
    }
    const at = this.#now();
    const entry: Entry = {
      id,
      state: "queued",
      handedOverAt: at,
      transitions: [],
      turn: null,
      window: null,
      takenUpSeq: 0,
    };
    this.#inFlight.set(id, entry);
    this.#advance(entry, "queued", at);
    return snapshot(entry);
  }

  /** `queued → delivered`. False for any other state or an unknown id. */
  delivered(requestId: string): boolean {
    const entry = this.#inFlight.get(requestId);
    if (entry?.state !== "queued") return false;
    this.#advance(entry, "delivered", this.#now());
    return true;
  }

  /**
   * `delivered → taken-up`, assigning the turn that started on the request. From `queued` (the
   * session reported before the post settled) it records `delivered` and then `taken-up` at this
   * event's time, so the chain is whole.
   */
  takenUp(requestId: string, turn: number): boolean {
    const entry = this.#inFlight.get(requestId);
    if (entry === undefined || (entry.state !== "queued" && entry.state !== "delivered")) return false;
    const at = this.#now();
    if (entry.state === "queued") this.#advance(entry, "delivered", at);
    entry.turn = turn;
    this.#takenUpCount += 1;
    entry.takenUpSeq = this.#takenUpCount;
    this.#advance(entry, "taken-up", at);
    return true;
  }

  /** `taken-up → answered`: the turn that took the request up has ended. */
  answer(requestId: string): boolean {
    const entry = this.#inFlight.get(requestId);
    if (entry?.state !== "taken-up") return false;
    this.#end(entry, "answered");
    return true;
  }

  /** Any nonterminal state `→ undelivered`: the request never reached the session. */
  undeliver(requestId: string): boolean {
    const entry = this.#inFlight.get(requestId);
    if (entry === undefined) return false;
    this.#end(entry, "undelivered");
    return true;
  }

  /**
   * `taken-up → unfinished`: the agent had the request, but its session went away before the turn
   * that took it up ended, so it may not have finished. False for any other state or an unknown
   * id: a request not yet taken up never reached the agent, and ends `undelivered` instead.
   */
  unfinish(requestId: string): boolean {
    const entry = this.#inFlight.get(requestId);
    if (entry?.state !== "taken-up") return false;
    this.#end(entry, "unfinished");
    return true;
  }

  /**
   * `delivered | taken-up → stopped-following`: the agent has the request, but the bridge stops
   * following it, so no answer for it will be seen. The caller vouches that a `delivered` request
   * reached the agent (its adapter could not take it back). False for `queued`, which was never
   * handed over and ends `undelivered` instead, and for an ended or unknown id.
   */
  stopFollowing(requestId: string): boolean {
    const entry = this.#inFlight.get(requestId);
    if (entry?.state !== "taken-up" && entry?.state !== "delivered") return false;
    this.#end(entry, "stopped-following");
    return true;
  }

  /** Attaches the request's confirmation window, cancelling any earlier one. False once terminal. */
  setWindow(requestId: string, handle: WindowHandle): boolean {
    const entry = this.#inFlight.get(requestId);
    if (entry === undefined) return false;
    entry.window?.cancel();
    entry.window = handle;
    return true;
  }

  /** Cancels and forgets the request's window. False once terminal or for an unknown id. */
  clearWindow(requestId: string): boolean {
    const entry = this.#inFlight.get(requestId);
    if (entry === undefined) return false;
    entry.window?.cancel();
    entry.window = null;
    return true;
  }

  /** Every request not yet terminal, in hand-over order. */
  inFlight(): readonly RequestRecord[] {
    return [...this.#inFlight.values()].map(snapshot);
  }

  /** The request that ended most recently, or null when none has. */
  lastEnded(): RequestRecord | null {
    const last = this.#history.at(-1);
    return last === undefined ? null : snapshot(last);
  }

  /** The bounded history of ended requests, oldest first. */
  recent(): readonly RequestRecord[] {
    return this.#history.map(snapshot);
  }

  /** The in-flight requests that `turn` took up, in hand-over order: the ones its end answers. */
  openForTurn(turn: number): readonly RequestRecord[] {
    return [...this.#inFlight.values()].filter((e) => e.state === "taken-up" && e.turn === turn).map(snapshot);
  }

  /** The in-flight request `turn` took up last, or null when it took up none. */
  mostRecentlyTakenUp(turn: number): RequestRecord | null {
    let latest: Entry | null = null;
    for (const entry of this.#inFlight.values()) {
      if (entry.state === "taken-up" && entry.turn === turn && (latest === null || entry.takenUpSeq > latest.takenUpSeq)) {
        latest = entry;
      }
    }
    return latest === null ? null : snapshot(latest);
  }

  #advance(entry: Entry, state: RequestState, at: number): void {
    const transition: RequestTransition = { state, at };
    entry.state = state;
    entry.transitions.push(transition);
    this.#onTransition?.(snapshot(entry), transition);
  }

  /** Makes `entry` terminal: cancels its window, moves it to history, then reports the transition. */
  #end(entry: Entry, state: EndedState): void {
    entry.window?.cancel();
    entry.window = null;
    this.#inFlight.delete(entry.id);
    this.#history.push(entry);
    while (this.#history.length > this.#historyLimit) this.#history.shift();
    this.#advance(entry, state, this.#now());
  }
}

/** A frozen, handle-free copy of an entry: what callers are allowed to see. */
function snapshot(entry: Entry): RequestRecord {
  return Object.freeze({
    id: entry.id,
    state: entry.state,
    handedOverAt: entry.handedOverAt,
    transitions: Object.freeze(entry.transitions.map((t) => Object.freeze({ ...t }))),
    turn: entry.turn,
  });
}
