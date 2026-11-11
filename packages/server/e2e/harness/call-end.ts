/**
 * How a scenario's call comes to an end: the scenario hangs up, or ends it as a lost page would
 * (`endCallAsPageLost`), or, in Tier B, the cap hangs up for it. Any other end is a drop, which is
 * a failure of the run. A scenario may place more than one call; each is judged on its own, from
 * its `voice.started` to the next.
 *
 * This module knows whether a call is already over, so that a scenario's hang-up after the cap
 * returns at once. Otherwise it would wait on an End button the page keeps disabled once a call is
 * over, and record the cap's end as the scenario's own failure. It tells an end the run caused
 * from a drop, so a call that fell away is never mistaken for a hang-up. It also keeps what the
 * report says about the cap. It does not press buttons or read the bridge's log itself: `run.ts`
 * hands it those steps.
 */
import { callDropReason } from "@agtvox/contracts";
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
 * The events of the latest call: from its `voice.started` on, or all of them when none has started.
 * An earlier call's end is not this call's.
 */
export function currentCall<E extends Pick<LoggedEvent, "kind">>(events: readonly E[]): readonly E[] {
  const start = events.findLastIndex((e) => e.kind === "voice.started");
  return start < 0 ? events : events.slice(start);
}

/** An event as the drop check reads it: its kind and, for the voice session's end, its `reason`. */
type EndEvent = Pick<LoggedEvent, "kind" | "data">;

/** The voice session's own end events, which carry GPT-Live's close reason (or "disconnected"). */
const VOICE_END_KINDS: ReadonlySet<string> = new Set(["voice.ended", "voice.closed"]);

/** What a drop is called when its end event carries no usable reason. */
const MISSING_REASON = "(missing)";

/**
 * Finds a call that ended without the run ending it: a voice end whose reason the bridge counts
 * as a drop (`callDropReason`, the same classification the page shows) and that no hang-up
 * preceded in the same call. A hang-up is a `call.ended` event, which the bridge logs for the
 * scenario's hang-up, for a call it ends as its page was lost, and for the cap's alike. After one,
 * the voice session's close (even a late `disconnected`) is the run's own doing, until the next
 * call starts (`voice.started`); a drop logged before any is still a drop, whether or not the cap
 * fires later. The log is read back from JSONL, so `data.reason` is not trusted to be a string: a
 * voice end without a usable reason fails closed, as a drop with reason "(missing)". Returns the
 * first drop's reason, or null.
 */
export function findDrop(events: readonly EndEvent[]): string | null {
  let hungUp = false;
  for (const event of events) {
    if (event.kind === "voice.started") hungUp = false;
    if (event.kind === "call.ended") hungUp = true;
    if (hungUp || !VOICE_END_KINDS.has(event.kind)) continue;
    const reason = (event.data as { reason?: unknown } | null | undefined)?.reason;
    if (typeof reason !== "string") return MISSING_REASON;
    if (callDropReason(reason) !== null) return reason;
  }
  return null;
}

/** The failed check a dropped call adds to the run; null when the call did not drop. */
export function dropCheck(events: readonly EndEvent[]): { name: string; ok: false; evidence: string } | null {
  const reason = findDrop(events);
  if (reason === null) return null;
  return {
    name: "the call stayed up until the run hung it up",
    ok: false,
    evidence: `the call dropped (reason: ${reason}); nothing in the run ended it`,
  };
}

/**
 * Tier B's cap on one scenario's call, as a hang-up and the report see it: its limit, and whether
 * it has ended the call.
 */
export class CallCap {
  #reached = false;

  constructor(readonly limitMs: number) {}

  /** Records that the cap fired and set about hanging the call up. */
  reach(): void {
    this.#reached = true;
  }

  get reached(): boolean {
    return this.#reached;
  }

  /**
   * The report's line for a call the cap ended; null until the cap has fired and the bridge has
   * logged the call's end among `events`, since a hang-up that did not land ended nothing.
   */
  reportLine(events: readonly Pick<LoggedEvent, "kind">[]): string | null {
    return this.#reached && callHasEnded(currentCall(events))
      ? `the Tier B call cap (${String(this.limitMs / 1000)} s) ended the call`
      : null;
  }
}

/** What a hang-up does on the page and in the bridge's log, injected by the runner. */
export interface HangUpSteps {
  /** The bridge's events so far, over every call the scenario placed (a live array). */
  readonly events: readonly EndEvent[];
  /** Whether the cap has already hung the call up. */
  capReached(): boolean;
  /** Waits for the page's End button to be enabled, then presses it. */
  pressEnd(): Promise<void>;
  /** Waits until the bridge logs the call's end. */
  waitForEnd(): Promise<void>;
}

/**
 * Hangs the latest call up, unless it is already over: its end is logged, or the cap has hung it
 * up and its own grace period bounds the rest. Says which it was. Rejects when a call dropped,
 * naming the reason, since a call that fell away is not one the run hung up.
 */
export async function hangUp(steps: HangUpSteps): Promise<"hung up" | "already over"> {
  const reason = findDrop(steps.events);
  if (reason !== null) throw new Error(`the call dropped before the hang-up (reason: ${reason})`);
  if (steps.capReached() || callHasEnded(currentCall(steps.events))) return "already over";
  await steps.pressEnd();
  await steps.waitForEnd();
  return "hung up";
}
