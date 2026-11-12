/**
 * A brief in-memory hand-off of say outcomes to the bound session's own plugin. It is not a
 * replay queue: a notice is kept for a few seconds so the next poll the plugin already makes can
 * collect it, is handed over exactly once, and is dropped if nobody collects it in that window.
 * There is no sequence, cursor, redelivery, file or log, and nothing is ever kept for another
 * session or across a rebind, unbind, bridge run or shutdown.
 *
 * It decides only who may collect (the bound session's id, exactly) and for how long; what a
 * poll answer looks like is `surface-polling.ts`'s, and how a line is drawn is the plugin's.
 * @see ../../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */
import type { SayNotice, SayNoticeOutcome } from "@agtvox/contracts";
import type { BridgeStateStore } from "../bridge/state-store.js";

/**
 * How long an uncollected notice survives. The plugin polls once a second while its session is
 * bound, but a poll that fails drops it to its idle cadence (five seconds) until one succeeds, so
 * the next collecting poll can come as late as that backoff plus one bound period after the
 * failure. The window must cover both (`say-notice-handoff.test.ts` pins this against the
 * plugin's own constants); it is still seconds, because a longer hold would only keep reply text
 * in memory after nobody is going to show it.
 */
export const SAY_NOTICE_HANDOFF_MS = 6000;
/** The most notices held at once; the oldest is dropped first. Replies come a few seconds apart. */
export const SAY_NOTICE_HANDOFF_LIMIT = 8;
/**
 * The most attempted text kept per notice, in UTF-16 units. It comfortably exceeds the 240-point
 * line the plugin draws, so an oversized reply is cut before it is held or sent.
 */
export const SAY_NOTICE_TEXT_LIMIT = 4096;

/** A held notice and the timer that drops it if nobody collects it. */
interface Held {
  readonly notice: SayNotice;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class SayNoticeHandoff {
  readonly #store: BridgeStateStore;
  readonly #unsubscribe: () => void;
  #held: Held[] = [];

  constructor(store: BridgeStateStore) {
    this.#store = store;
    // Any change of the bound session (unbind, or another id) voids what was held for the old one.
    this.#unsubscribe = store.subscribe(() => {
      const id = store.state.session?.id;
      if (this.#held.some((held) => held.notice.sessionId !== id)) this.clear();
    });
  }

  /** Holds a notice only for the bound, known session; returns whether one was issued. */
  publish(call: { readonly sessionId: string | null; readonly text: string }, outcome: SayNoticeOutcome): boolean {
    const bound = this.#store.state.session?.id;
    if (call.sessionId === null || call.sessionId === "" || call.sessionId !== bound) return false;
    const notice: SayNotice = { sessionId: call.sessionId, text: call.text.slice(0, SAY_NOTICE_TEXT_LIMIT), outcome };
    const held: Held = { notice, timer: setTimeout(() => { this.#drop(held); }, SAY_NOTICE_HANDOFF_MS) };
    held.timer.unref();
    this.#held.push(held);
    while (this.#held.length > SAY_NOTICE_HANDOFF_LIMIT) {
      const oldest = this.#held[0];
      if (oldest !== undefined) this.#drop(oldest);
    }
    return true;
  }

  /**
   * Hands over, once, what is held for `sessionId`, which must be the bound session's id; any
   * other caller gets nothing and takes nothing.
   */
  take(sessionId: string): readonly SayNotice[] {
    if (sessionId === "" || sessionId !== this.#store.state.session?.id) return [];
    const mine = this.#held.filter((held) => held.notice.sessionId === sessionId);
    for (const held of mine) this.#drop(held);
    return mine.map((held) => held.notice);
  }

  /** Forgets everything held: a rebind, a changed run or shutdown ends the hand-off window. */
  clear(): void {
    for (const held of [...this.#held]) this.#drop(held);
  }

  /** Clears and stops watching the state; the hand-off holds nothing afterwards. */
  close(): void {
    this.clear();
    this.#unsubscribe();
  }

  #drop(held: Held): void {
    clearTimeout(held.timer);
    this.#held = this.#held.filter((candidate) => candidate !== held);
  }
}
