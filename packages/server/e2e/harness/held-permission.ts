/**
 * Whether a permission was held while a scenario waited for the bridge to offer or judge a reply.
 *
 * The bridge keeps an unheard reply back while a permission waits for a voice verdict, so a wait
 * that ran out while one was held says nothing about the behavior under test: the check gives no
 * verdict (`confounded`) instead of failing. A wait that was met is judged as usual, whatever was
 * held. Responsible for reading that from the bridge's events and recording the check; the scenario
 * decides what it waits for and from when.
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { ScenarioContext } from "./scenario.js";

/** The events that end a hold: each names the permission it ends. */
const HOLD_ENDS: ReadonlySet<LoggedEvent["kind"]> = new Set(["permission.expired", "permission.resolved", "permission.withdrawn", "permission.released"]);

/**
 * The first permission held at any time after the event numbered `sinceSeq`, including one whose
 * hold began earlier and had not ended by then; null when none was.
 */
export function permissionHeldSince(events: readonly LoggedEvent[], sinceSeq: number): LoggedEvent | null {
  const endedBefore = (held: LoggedEvent): boolean =>
    events.some((e) => HOLD_ENDS.has(e.kind) && e.permission === held.permission && e.seq > held.seq && e.seq <= sinceSeq);
  return events.find((e) => e.kind === "permission.held" && !endedBefore(e)) ?? null;
}

/**
 * Records the check `name` on a wait that began after the event numbered `sinceSeq`: judged by
 * `ok`, unless it was not met and a permission was held meanwhile, which is confounded.
 */
export function checkUnlessHeld(
  ctx: Pick<ScenarioContext, "check" | "noVerdict"> & { readonly bridge: { readonly events: readonly LoggedEvent[] } },
  sinceSeq: number,
  name: string,
  ok: boolean,
  evidence: string,
): void {
  const held = ok ? null : permissionHeldSince(ctx.bridge.events, sinceSeq);
  if (held === null) ctx.check(name, ok, evidence);
  else ctx.noVerdict(name, "confounded", `${evidence}; a permission was held during the wait (${held.ts}: ${held.msg})`);
}
