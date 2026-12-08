/**
 * Bounds how many of a page's peer-state reports (`call.reportPeer`) the bridge writes to its
 * event log. The bound lives in the bridge because a page can be buggy or hostile: a flapping
 * connection, or a page that simply never stops, must not decide how large the log grows.
 *
 * Responsible for: deciding, per report, whether it is logged, a repeat of the surface's previous
 * report, or over the cap, and telling the caller the one report that crossed the cap so the cap
 * is itself logged exactly once. Not responsible for logging, for who may report, or for what a
 * report means.
 *
 * The budget belongs to a key, not to a surface: a key is the call the reporting surface holds,
 * or one shared key for reports from surfaces that hold none. Every surface reporting under a
 * key spends that key's one budget, and reports under different keys cannot reset each other,
 * because the state of up to {@link PEER_REPORT_KEYS_REMEMBERED} keys is kept at once.
 *
 * Invariants:
 *  - for any one key, at most {@link PEER_REPORTS_LOGGED_PER_CALL} reports are admitted and one is
 *    flagged as having crossed the cap, so a call costs at most 101 lines however its reports
 *    are spread over surfaces, and however they interleave with another key's;
 *  - memory is bounded: at most {@link PEER_REPORT_KEYS_REMEMBERED} keys, and for each the latest
 *    report of at most {@link PEER_REPORT_SURFACES_REMEMBERED} surfaces, least recently used
 *    first out;
 *  - a key that falls out of memory (more than that many other keys reported since) starts a fresh
 *    budget if it reports again. Calls are minted by the bridge one at a time, so this is a
 *    bound on a long-running bridge's memory, not a way past a call's cap.
 */

/**
 * How many reports are logged for one key. A call's connection changes state a handful of times
 * when it behaves (connecting, connected, a brief disconnect); a flapping one can pass this in
 * seconds, and what comes after adds nothing a reader can use.
 */
export const PEER_REPORTS_LOGGED_PER_CALL = 100;

/** How many keys' budgets are remembered at once. */
export const PEER_REPORT_KEYS_REMEMBERED = 8;

/** How many surfaces' latest reports are remembered per key, to recognise a repeat. */
export const PEER_REPORT_SURFACES_REMEMBERED = 16;

/** What became of one report. */
export type PeerReportOutcome = "logged" | "repeat" | "limit";

/** The verdict on one report; `firstOverLimit` is true for exactly one report per key. */
export interface PeerReportVerdict {
  readonly outcome: PeerReportOutcome;
  readonly firstOverLimit: boolean;
}

/** What is remembered for one key. */
interface KeyBudget {
  logged: number;
  limitNoted: boolean;
  /** Each surface's latest report (logged or not), least recently reported first. */
  readonly last: Map<string, string>;
}

/** Decides which peer reports reach the log; see the module comment. */
export class PeerReportLimiter {
  readonly #limit: number;
  /** Budgets by key, least recently used first. */
  readonly #budgets = new Map<string, KeyBudget>();

  constructor(limit: number = PEER_REPORTS_LOGGED_PER_CALL) {
    this.#limit = limit;
  }

  /**
   * Judges a report from `surfaceId` under `key`. `states` is the report's content, compared with
   * the surface's previous report under the same key.
   */
  admit(key: string, surfaceId: string, states: string): PeerReportVerdict {
    const budget = this.#budgetFor(key);
    const repeat = budget.last.get(surfaceId) === states;
    budget.last.delete(surfaceId);
    budget.last.set(surfaceId, states);
    if (repeat) {
      return { outcome: "repeat", firstOverLimit: false };
    }
    if (budget.last.size > PEER_REPORT_SURFACES_REMEMBERED) {
      const oldest = budget.last.keys().next();
      if (oldest.done !== true) budget.last.delete(oldest.value);
    }
    if (budget.logged >= this.#limit) {
      const firstOverLimit = !budget.limitNoted;
      budget.limitNoted = true;
      return { outcome: "limit", firstOverLimit };
    }
    budget.logged += 1;
    return { outcome: "logged", firstOverLimit: false };
  }

  /** The key's budget, made most recently used; the least recently used key is forgotten past the bound. */
  #budgetFor(key: string): KeyBudget {
    const known = this.#budgets.get(key);
    const budget = known ?? { logged: 0, limitNoted: false, last: new Map<string, string>() };
    this.#budgets.delete(key);
    this.#budgets.set(key, budget);
    if (this.#budgets.size > PEER_REPORT_KEYS_REMEMBERED) {
      const oldest = this.#budgets.keys().next();
      if (oldest.done !== true) this.#budgets.delete(oldest.value);
    }
    return budget;
  }
}
