/**
 * Bounds how many of a page's peer-state reports (`call.reportPeer`) the bridge writes to its
 * event log. The bound lives in the bridge because a page can be buggy or hostile: a flapping
 * connection, or a page that simply never stops, must not decide how large the log grows.
 *
 * Responsible for: deciding, per report, whether it is logged, a repeat of the surface's previous
 * report, or over the call's cap, and telling the caller the one report that crossed the cap so
 * the cap is itself logged exactly once. Not responsible for logging, for who may report, or for
 * what a report means.
 *
 * Invariant: at most {@link PEER_REPORTS_LOGGED_PER_CALL} reports are admitted for one call, and
 * state is kept for one call at a time (a different `callKey` starts a fresh count).
 */

/**
 * How many peer reports are logged for one call. A call's connection changes state a handful of
 * times when it behaves (connecting, connected, a brief disconnect); a flapping one can pass this
 * in seconds, and what comes after adds nothing a reader can use.
 */
export const PEER_REPORTS_LOGGED_PER_CALL = 100;

/** What became of one report. */
export type PeerReportOutcome = "logged" | "repeat" | "limit";

/** The verdict on one report; `firstOverLimit` is true for exactly one report per call. */
export interface PeerReportVerdict {
  readonly outcome: PeerReportOutcome;
  readonly firstOverLimit: boolean;
}

/** Decides which peer reports reach the log; see the module comment. */
export class PeerReportLimiter {
  readonly #limit: number;
  #callKey: string | null = null;
  #logged = 0;
  #limitNoted = false;
  /** The states of each surface's latest report (logged or not), to drop an identical next one. */
  readonly #last = new Map<string, string>();

  constructor(limit: number = PEER_REPORTS_LOGGED_PER_CALL) {
    this.#limit = limit;
  }

  /**
   * Judges a report from `surfaceId` about the call `callKey` (any stable text naming the call,
   * or the surface itself when it holds none). `states` is the report's content, compared with
   * the surface's previous report.
   */
  admit(callKey: string, surfaceId: string, states: string): PeerReportVerdict {
    if (callKey !== this.#callKey) {
      this.#callKey = callKey;
      this.#logged = 0;
      this.#limitNoted = false;
      this.#last.clear();
    }
    if (this.#last.get(surfaceId) === states) return { outcome: "repeat", firstOverLimit: false };
    this.#last.set(surfaceId, states);
    if (this.#logged >= this.#limit) {
      const firstOverLimit = !this.#limitNoted;
      this.#limitNoted = true;
      return { outcome: "limit", firstOverLimit };
    }
    this.#logged += 1;
    return { outcome: "logged", firstOverLimit: false };
  }
}
