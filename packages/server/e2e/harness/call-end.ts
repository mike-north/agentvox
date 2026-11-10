/**
 * How a scenario's call comes to an end: the scenario hangs up, or, in Tier B, the per-call cap
 * hangs up for it.
 *
 * This module knows whether a call is already over, so that a scenario's hang-up after the cap
 * returns at once. Otherwise it would wait on an End button the page keeps disabled once a call is
 * over, and record the cap's end as the scenario's own failure. It also keeps what the report says
 * about the cap. It does not press buttons or read the bridge's log itself: `run.ts` hands it
 * those steps.
 */
import type { LoggedEvent } from "../../src/observability/events.js";

/** The bridge events that mean the call is over: the call ended, or the voice session ended or closed. */
const CALL_END_KINDS: ReadonlySet<string> = new Set(["call.ended", "voice.ended", "voice.closed"]);

/** Whether `event` means the call is over. */
export function isCallEnd(event: Pick<LoggedEvent, "kind">): boolean {
  return CALL_END_KINDS.has(event.kind);
}

/** Whether the bridge has logged the call's end among `events`. */
export function callHasEnded(events: readonly Pick<LoggedEvent, "kind">[]): boolean {
  return events.some(isCallEnd);
}

/**
 * Tier B's cap on one scenario's call, as a hang-up and the report see it: its limit, and whether
 * it has ended the call.
 */
export class CallCap {
  #reached = false;

  constructor(readonly limitMs: number) {}

  /** Records that the cap fired and hung the call up. */
  reach(): void {
    this.#reached = true;
  }

  get reached(): boolean {
    return this.#reached;
  }

  /** The report's line for a call the cap ended; null while it has not. */
  reportLine(): string | null {
    return this.#reached ? `the Tier B call cap (${String(this.limitMs / 1000)} s) ended the call` : null;
  }
}

/** What a hang-up does on the page and in the bridge's log, injected by the runner. */
export interface HangUpSteps {
  /** The bridge's events so far (a live array). */
  readonly events: readonly Pick<LoggedEvent, "kind">[];
  /** Whether the cap has already hung the call up. */
  capReached(): boolean;
  /** Waits for the page's End button to be enabled, then presses it. */
  pressEnd(): Promise<void>;
  /** Waits until the bridge logs the call's end. */
  waitForEnd(): Promise<void>;
}

/**
 * Hangs the call up, unless it is already over: an end is logged, or the cap has hung it up and
 * its own grace period bounds the rest. Says which it was.
 */
export async function hangUp(steps: HangUpSteps): Promise<"hung up" | "already over"> {
  if (steps.capReached() || callHasEnded(steps.events)) return "already over";
  await steps.pressEnd();
  await steps.waitForEnd();
  return "hung up";
}
