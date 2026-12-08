/**
 * Turns hook arrivals into `hooks.received` events, so the log tells "no hooks at all" apart from
 * "hooks only from the wrong session". Every hook from the bound session is one event. Hooks from
 * any other session (with a user-scope install, every other session the user runs) would drown
 * the log, so a retained unbound window reports at most once per {@link UNBOUND_HOOK_REPORT_INTERVAL_MS}
 * and counts the hooks skipped between reports. Only the {@link MAX_UNBOUND_HOOK_WINDOWS} most
 * recently active windows are retained. An evicted sender starts a fresh window on its next hook.
 *
 * It only reports: it decides nothing about a hook and keeps no state beyond the per-session
 * windows. It never throws, so it is safe to call from the hook path.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.4, hooks at hop 6)
 */
import { optional } from "../util/optional.js";
import type { HookName } from "./event-types.js";
import type { EventSink } from "./events.js";

/** The shortest gap between two `hooks.received` events for one session that is not bound. */
export const UNBOUND_HOOK_REPORT_INTERVAL_MS = 60_000;

/** Maximum diagnostic windows retained for unbound senders, including the unnamed sender. */
const MAX_UNBOUND_HOOK_WINDOWS = 256;

/** Collaborators of {@link HookArrivals}. */
export interface HookArrivalsOptions {
  /** Where the events go (the server's sink, which adds the call in scope). */
  readonly emit: EventSink;
  /** Clock, injectable for tests. */
  readonly now?: () => number;
}

/** One unbound sender's reporting window: when it was last reported, and what was skipped since. */
interface Window {
  reportedAt: number;
  suppressed: number;
}

/** The key payloads naming no session are limited under, as if they came from one sender. */
const NO_SESSION = Symbol("no session");

/** Reports hook arrivals as events, rate-limiting the sessions the bridge is not bound to. */
export class HookArrivals {
  readonly #emit: EventSink;
  readonly #now: () => number;
  /** Least to most recently active, including hooks suppressed within a reporting window. */
  readonly #windows = new Map<string | typeof NO_SESSION, Window>();

  constructor(opts: HookArrivalsOptions) {
    this.#emit = opts.emit;
    this.#now = opts.now ?? Date.now;
  }

  /**
   * Records one hook: `sessionId` is the payload's session (null when it named none) and `bound`
   * whether that is the bound session.
   */
  record(hook: HookName, sessionId: string | null, bound: boolean): void {
    let suppressed = 0;
    if (!bound) {
      const key = sessionId ?? NO_SESSION;
      const now = this.#now();
      const window = this.#windows.get(key);
      this.#windows.delete(key);
      if (window !== undefined && now - window.reportedAt < UNBOUND_HOOK_REPORT_INTERVAL_MS) {
        window.suppressed += 1;
        this.#windows.set(key, window);
        return;
      }
      suppressed = window?.suppressed ?? 0;
      this.#windows.set(key, { reportedAt: now, suppressed: 0 });
      if (this.#windows.size > MAX_UNBOUND_HOOK_WINDOWS) {
        const oldest = this.#windows.keys().next();
        if (!oldest.done) {
          this.#windows.delete(oldest.value);
        }
      }
    }
    const from = sessionId === null ? "a payload naming no session" : bound ? "the bound session" : `session ${sessionId}`;
    this.#emit({
      level: bound ? "debug" : "info",
      src: "hooks",
      kind: "hooks.received",
      msg: `${hook} hook from ${from}${suppressed === 0 ? "" : ` (${String(suppressed)} more since the last report)`}`,
      ...optional({ ids: sessionId === null ? undefined : { session: sessionId } }),
      data: { hook, bound, suppressed },
    });
  }
}
