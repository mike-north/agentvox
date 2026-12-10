/**
 * Accounts for one call's observed standby time or estimates the eligible silence with standby
 * disabled. Only durations cross this boundary, so the estimate also works without transcript logs.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations#managing-idle-sessions
 * @see https://developers.openai.com/api/docs/pricing#gpt-live
 */
import type { CallStandbySavings } from "@agtvox/contracts";
import { STANDBY_IDLE_TIMEOUT_S } from "../config.js";

/** Difference between the active and standby rates, in USD per millisecond. */
const SAVINGS_PER_MS = 0.03 / 60_000;

/** Tracks nonoverlapping time intervals with a clock shared by all observations of the call. */
export class StandbySavings {
  readonly #enabled: boolean;
  #pausedSince: number | null = null;
  #quietSince: number | null;
  #totalMs = 0;

  constructor(enabled: boolean, startedAt: number) {
    this.#enabled = enabled;
    this.#quietSince = startedAt;
  }

  /** Duplicate provider transitions leave the original interval intact. */
  transition(paused: boolean, at: number): void {
    if (!this.#enabled) return;
    if (paused) {
      this.#pausedSince ??= at;
    } else if (this.#pausedSince !== null) {
      this.#totalMs += Math.max(0, at - this.#pausedSince);
      this.#pausedSince = null;
    }
  }

  /** Transcript activity in either direction starts a fresh quiet stretch. */
  speech(at: number): void {
    if (this.#enabled || this.#quietSince === null) return;
    this.#totalMs += this.#eligibleQuietMs(at);
    this.#quietSince = at;
  }

  /** Time waiting for a spoken request is ineligible for the counterfactual. */
  requestPending(pending: boolean, at: number): void {
    if (this.#enabled || pending === (this.#quietSince === null)) return;
    if (pending) {
      this.#totalMs += this.#eligibleQuietMs(at);
      this.#quietSince = null;
    } else {
      this.#quietSince = at;
    }
  }

  /** Reads savings without closing the interval. A lost call can count only its confirmed pauses. */
  at(at: number, confirmedThrough = true): CallStandbySavings {
    const currentMs = this.#enabled
      ? (this.#pausedSince === null || !confirmedThrough ? 0 : Math.max(0, at - this.#pausedSince))
      : this.#eligibleQuietMs(at);
    const milliseconds = this.#totalMs + currentMs;
    return { mode: this.#enabled ? "measured" : "estimated", milliseconds, usd: milliseconds * SAVINGS_PER_MS };
  }

  #eligibleQuietMs(at: number): number {
    return this.#quietSince === null ? 0 : Math.max(0, at - this.#quietSince - STANDBY_IDLE_TIMEOUT_S * 1_000);
  }
}
