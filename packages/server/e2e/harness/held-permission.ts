/**
 * Whether a permission was held while a scenario waited for the bridge to offer or judge a reply.
 *
 * The bridge keeps an unheard reply back while a permission waits for a voice verdict, so a wait
 * that ran out behind one says nothing about the behavior under test: the check gives no
 * verdict (`confounded`) instead of failing. A wait that was met is judged as usual, whatever was
 * held. Responsible for reading that from the bridge's events and recording the check; the scenario
 * decides what it waits for and from when.
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { ScenarioContext } from "./scenario.js";

/** The events that end a hold: each names the permission it ends. */
const HOLD_ENDS: ReadonlySet<LoggedEvent["kind"]> = new Set(["permission.expired", "permission.resolved", "permission.withdrawn", "permission.released"]);

/**
 * The time a re-offer or its verdict needs once nothing holds it back: the bridge's ten-second heard
 * window and some slack. A hold that ended longer ago than this no longer explains an unmet wait.
 */
export const AFTER_HOLD_MS = 15_000;

/** A permission still held at `now` (epoch ms), or whose hold ended less than {@link AFTER_HOLD_MS} before it; null when none. */
export function permissionHeldAt(events: readonly LoggedEvent[], now: number): LoggedEvent | null {
  const endedLongAgo = (held: LoggedEvent): boolean =>
    events.some((e) => HOLD_ENDS.has(e.kind) && e.permission === held.permission && e.seq > held.seq && now - Date.parse(e.ts) >= AFTER_HOLD_MS);
  return events.find((e) => e.kind === "permission.held" && !endedLongAgo(e)) ?? null;
}

/**
 * Records the check `name` on a wait that just ended at `now`: judged by `ok`, unless it was not
 * met and a permission kept it from being met ({@link permissionHeldAt}), which is confounded.
 */
export function checkUnlessHeld(
  ctx: Pick<ScenarioContext, "check" | "noVerdict"> & { readonly bridge: { readonly events: readonly LoggedEvent[] } },
  name: string,
  ok: boolean,
  evidence: string,
  now = Date.now(),
): void {
  const held = ok ? null : permissionHeldAt(ctx.bridge.events, now);
  if (held === null) ctx.check(name, ok, evidence);
  else ctx.noVerdict(name, "confounded", `${evidence}; a permission was held during the wait (${held.ts}: ${held.msg})`);
}
