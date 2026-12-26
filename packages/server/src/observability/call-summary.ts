/**
 * Derives a call's evidence from structured event facts. It never copies messages, transcripts,
 * error text or arbitrary data into a summary. Request outcomes may arrive after the call ends;
 * a reader must supply the run's later events as well as the call's own events.
 */
import type { LoggedEvent } from "./events.js";
import { callStandbySavingsSchema, type CallStandbySavings } from "@agtvox/contracts";

/** Reasons a call needs inspection, stable across readers. */
export type CallFlag = "request-lost" | "call-dropped" | "typed-turn" | "possibly-unmeant-action";
/** Where an action originated, as established by an event. */
export type ActionSource = "trigger" | "page" | "terminal" | "bridge" | "unknown";
/** Counts by action and source. */
export type ActionCounts = Record<"stop" | "hangup" | "approval" | "denial", Record<ActionSource, number | null>>;
/** A bounded record of the facts known about one call. Null means the log did not establish coverage. */
export interface CallSummary {
  readonly run: string;
  readonly call: string;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly status: "clean" | "flagged" | "unresolved";
  readonly flags: readonly CallFlag[];
  readonly requests: { readonly handedOver: number | null; readonly spoken: number | null; readonly noticeIssued: number | null; readonly lost: number | null; readonly open: number | null; readonly handoverPending: number | null };
  readonly typedTurns: number | null;
  readonly voiceTurns: number | null;
  readonly terminalPermissions: { readonly approved: number; readonly notRun: number; readonly unknown: number } | null;
  readonly actions: ActionCounts;
  readonly drop: { readonly dropped: boolean; readonly reason: string | null } | null;
  /** Dollar value of observed standby or eligible silence, if the call recorded it. */
  readonly standbySavings: CallStandbySavings | null;
}

/** The window in which a repeated delegation may indicate an action was unintended. */
const REPEAT_WINDOW_MS = 10_000;

/** Event data can lack a field in older or damaged records; absence is not a zero. */
function field(data: unknown, key: string): unknown {
  return typeof data === "object" && data !== null && key in data ? Reflect.get(data, key) : undefined;
}

/** Both final media closure and retirement of a disconnected phone can finish a call. */
export function endsCall(event: LoggedEvent): boolean {
  return (event.kind === "voice.ended" && field(event.data, "continuing") !== true) ||
    (event.kind === "call.ended" && field(event.data, "endsRetainedCall") === true);
}

/** Provider replacement belongs to the original call span. */
export function startsCall(event: LoggedEvent): boolean {
  return event.kind === "voice.started" && field(event.data, "rejoined") !== true;
}
/** Sources without a reliable event remain unknown rather than implying no action. */
function counts(): ActionCounts {
  const bySource = (): Record<ActionSource, number | null> => ({ trigger: 0, page: null, terminal: null, bridge: null, unknown: null });
  const hangup = bySource();
  hangup.page = 0; hangup.terminal = 0; hangup.bridge = 0;
  return { stop: bySource(), hangup, approval: bySource(), denial: bySource() };
}

/** Derives a summary from one run's events, including events recorded after the call. */
export function summarizeCall(events: readonly LoggedEvent[], run: string, call: string): CallSummary {
  const all = events.filter((e) => e.run === run).sort((a, b) => a.seq - b.seq);
  const own = all.filter((e) => e.call === call);
  const start = own.find(startsCall);
  if (start === undefined) throw new Error("call has no start event");
  const end = own.find(endsCall);
  const covered = own.some((e) => e.kind === "call.summary-coverage");
  const queued = new Set(own.filter((e) => e.kind === "request.queued").flatMap((e) => e.request === undefined ? [] : [e.request]));
  const requestIds = new Set(own.filter((e) => e.kind === "request.handed-over").flatMap((e) => e.request === undefined ? [] : [e.request]));
  let handoverPending = 0;
  for (const id of queued) {
    if (all.some((e) => e.request === id && e.kind === "request.handed-over")) requestIds.add(id);
    else if (!all.some((e) => e.request === id && e.kind === "request.post-failed")) handoverPending += 1;
  }
  let spoken = 0;
  let notices = 0;
  let lost = 0;
  let open = 0;
  for (const id of requestIds) {
    const related = all.filter((e) => e.request === id);
    if (related.some((e) => e.kind === "request.reply-voiced")) spoken += 1;
    else if (related.some((e) => e.kind === "request.notice-issued")) notices += 1;
    else {
      const silentTurn = related.some((e) => e.kind === "request.turn-ended" && field(e.data, "summary") === "silent");
      const stoppedFollowing = related.some((e) => e.kind === "request.stopped-following");
      const beganAt = own.find((e) => (e.kind === "request.queued" || e.kind === "request.handed-over") && e.request === id)?.seq ?? Infinity;
      const bridgeStopped = all.some((e) => e.kind === "bridge.stopped" && e.seq > beganAt);
      if (silentTurn || stoppedFollowing || bridgeStopped) lost += 1;
      else open += 1;
    }
  }
  const actions = counts();
  let actionAt: number | null = null;
  let unmeant = false;
  for (const e of own) {
    let action: keyof ActionCounts | null = null;
    let source: ActionSource = "unknown";
    if (e.kind === "interrupt.sent") { action = "stop"; source = "trigger"; }
    if (e.kind === "permission.resolved") { action = field(e.data, "behavior") === "allow" ? "approval" : "denial"; source = "trigger"; }
    if (e.kind === "permission.terminal-outcome" && field(e.data, "outcome") === "approved") { action = "approval"; source = "terminal"; }
    if (e.kind === "call.ended") {
      const by = field(e.data, "by");
      if (by === "agent" || by === "terminal" || by === "page" || by === "phone" || by === "ended-from-laptop" || by === "page-lost" || by === "phone-link-failed") {
        action = "hangup";
        source = by === "agent" ? "trigger" : by === "terminal" ? "terminal" : by === "page-lost" || by === "phone-link-failed" ? "bridge" : "page";
      }
    }
    if (action !== null) { actions[action][source] = (actions[action][source] ?? 0) + 1; actionAt = Date.parse(e.ts); }
    if (e.kind === "request.repeated" && actionAt !== null) {
      const elapsed = Date.parse(e.ts) - actionAt;
      if (elapsed >= 0 && elapsed <= REPEAT_WINDOW_MS) unmeant = true;
    }
  }
  const permissions = new Set(own.filter((e) => (e.kind === "permission.observed" || e.kind === "permission.terminal-outcome")).flatMap((e) => e.permission === undefined ? [] : [e.permission]));
  let terminalApproved = 0;
  let notRun = 0;
  let unknown = 0;
  for (const id of permissions) {
    const related = own.filter((e) => e.permission === id);
    if (related.some((e) => e.kind === "permission.resolved")) continue;
    const outcome = related.find((e) => e.kind === "permission.terminal-outcome");
    if (field(outcome?.data, "outcome") === "approved") terminalApproved += 1;
    else if (field(outcome?.data, "outcome") === "not-run") notRun += 1;
    else unknown += 1;
  }
  if (!covered) {
    for (const action of Object.values(actions)) {
      for (const source of ["trigger", "page", "terminal", "bridge", "unknown"] as const) action[source] = null;
    }
  }
  actions.approval.terminal = covered && unknown === 0 ? terminalApproved : null;
  actions.denial.terminal = null;
  const endedBy = own.find((e) => e.kind === "call.ended");
  const by = field(endedBy?.data, "by");
  const droppedBy = by === "page-lost" || by === "phone-link-failed" || by === "phone-rejoin-expired" ? by : null;
  const closing = own.find((e) => e.kind === "call.ended" || e.kind === "call.replaced" || e.kind === "call.moved-to-phone");
  const shutdown = all.find((e) => e.kind === "bridge.stopped" && e.seq > start.seq && e.seq < (end?.seq ?? 0));
  if (covered && shutdown !== undefined && (closing === undefined || shutdown.seq < closing.seq)) actions.hangup.bridge = (actions.hangup.bridge ?? 0) + 1;
  const expectedEnd = closing !== undefined || shutdown !== undefined;
  const voiceReason = field(end?.data, "reason");
  const dropReason = voiceReason === "disconnected" || voiceReason === "expired" || voiceReason === "connection_lost" ? voiceReason : "voice-ended";
  const drop = end === undefined ? null : droppedBy !== null ? { dropped: true, reason: droppedBy } : expectedEnd ? { dropped: false, reason: null } : covered ? { dropped: true, reason: dropReason } : null;
  const hooksSeen = own.some((e) => (e.kind === "hooks.received" && field(e.data, "bound") === true) || e.kind === "session.prompt-submitted");
  // Each voice session accounts for its own intervals. A rejoin keeps the call ID and
  // standby mode, so its summary includes every completed session and excludes the gap.
  let standbySavings: CallStandbySavings | null = null;
  for (const entry of own) {
    if (entry.kind !== "call.standby-savings") continue;
    const savings = callStandbySavingsSchema.safeParse(entry.data);
    if (!savings.success) continue;
    if (standbySavings === null) {
      standbySavings = { ...savings.data };
    } else if (standbySavings.mode === savings.data.mode) {
      standbySavings.milliseconds += savings.data.milliseconds;
      standbySavings.usd += savings.data.usd;
    }
  }
  const typed = own.filter((e) => e.kind === "session.prompt-submitted" && field(e.data, "spoken") === false).length;
  const flags: CallFlag[] = [];
  if (covered && lost > 0) flags.push("request-lost");
  if (drop?.dropped === true) flags.push("call-dropped");
  if (typed > 0) flags.push("typed-turn");
  if (unmeant) flags.push("possibly-unmeant-action");
  return {
    run, call, startedAt: start.ts, endedAt: end?.ts ?? null,
    status: flags.length > 0 ? "flagged" : !covered || !hooksSeen || open > 0 || handoverPending > 0 || unknown > 0 || end === undefined ? "unresolved" : "clean",
    flags, requests: { handedOver: covered ? requestIds.size : null, spoken: covered ? spoken : null, noticeIssued: covered ? notices : null, lost: covered ? lost : null, open: covered ? open : null, handoverPending: covered ? handoverPending : null },
    typedTurns: covered && hooksSeen ? typed : null, voiceTurns: covered && hooksSeen ? own.filter((e) => e.kind === "session.prompt-submitted" && field(e.data, "spoken") === true).length : null,
    terminalPermissions: covered ? { approved: terminalApproved, notRun, unknown } : null, actions, drop,
    standbySavings,
  };
}
