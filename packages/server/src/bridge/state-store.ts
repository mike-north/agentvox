/**
 * The bridge's state store: its only record of the {@link BridgeState} it has published to
 * surfaces, with the process run that state belongs to and a revision counter.
 *
 * Invariants a surface relies on:
 *  - `run` is fixed for the store's life, so a surface that sees a different `run` knows the
 *    bridge restarted and resyncs;
 *  - `rev` starts at 0 and rises by exactly one per change, and only on a change: setting a state
 *    deep-equal to the current one is not a change, so an ack's `rev` and a `state`'s `rev` agree
 *    on what "the state that reflects this" means;
 *  - listeners hear every change synchronously, in subscription order, before `set` returns, so a
 *    transport can send the new `state` before it sends the ack of the command that caused it.
 *
 * It does not derive state (see `derive-state.ts`) or decide who may see which field (the
 * transports strip what a role may not see).
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Envelopes")
 */
import type { BridgeState } from "@agtvox/contracts";
import { isDeepStrictEqual } from "node:util";

/** One published change: the state at revision `rev` of run `run`. */
export interface StateChange {
  readonly run: string;
  readonly rev: number;
  readonly state: BridgeState;
}

export class BridgeStateStore {
  readonly #run: string;
  #rev = 0;
  #state: BridgeState;
  readonly #listeners = new Set<(change: StateChange) => void>();

  constructor(initial: BridgeState, run: string) {
    this.#state = initial;
    this.#run = run;
  }

  /** The bridge process run this state belongs to. */
  get run(): string {
    return this.#run;
  }

  /** How many changes this run has published; 0 for the initial state. */
  get rev(): number {
    return this.#rev;
  }

  /** The latest published state. */
  get state(): BridgeState {
    return this.#state;
  }

  /**
   * Publishes `next` if it differs from the current state, telling every listener. Returns
   * whether it was a change.
   */
  set(next: BridgeState): boolean {
    if (isDeepStrictEqual(next, this.#state)) return false;
    this.#state = next;
    this.#rev += 1;
    const change: StateChange = { run: this.#run, rev: this.#rev, state: next };
    for (const listener of [...this.#listeners]) listener(change);
    return true;
  }

  /** Calls `listener` on every change from now on; the returned function stops it. */
  subscribe(listener: (change: StateChange) => void): () => void {
    // A wrapper, so subscribing the same function twice yields two independent subscriptions.
    const entry = (change: StateChange): void => {
      listener(change);
    };
    this.#listeners.add(entry);
    return () => {
      this.#listeners.delete(entry);
    };
  }
}
