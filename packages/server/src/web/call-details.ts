/**
 * The companion page's debug details: a short list of facts about the call, under a collapsed
 * "details" toggle, for a person working out why the call behaves as it does. It restates what the
 * page already knows, in plain words, and adds nothing the page does not already receive.
 *
 * Holds no secret by construction: it reads only the call's phase and media, whether the voice
 * model is paused and may pause, the ids and delivery states of spoken requests, whether a permission question
 * is pending (never its tool or command), the mute, the bound session's label and the names of
 * the bridge features that are missing. Never reply tokens, the remote link or its key, a `.env`
 * value or transcript text.
 *
 * DOM-free so the wording is unit tested; `main.ts` renders the rows and remembers whether the
 * toggle is open.
 */
import type { BridgeFeatures, BridgeSessionState, CallPhase, CallStandby, RequestInFlight } from "@agtvox/contracts";
import type { CallFacts, CallInference } from "./call-view.js";

/** One row of the details list: what it is, and its value in words. */
export interface DetailRow {
  readonly label: string;
  readonly value: string;
}

/**
 * When the page last saw the call's inference state change, so the details can say how long it
 * has held. `sinceMs` is this page's clock. `seenChange` is false when the page found the state
 * already set (it opened, or reconnected, mid-call), so the time is a lower bound.
 */
export interface InferenceClock {
  readonly inference: CallInference;
  readonly sinceMs: number;
  readonly seenChange: boolean;
}

/**
 * The clock after the page reads `inference` at `nowMs`. A change restarts it; the same state
 * keeps it; no state (no live call, an older bridge, or no bridge to hear from) clears it, so the
 * next state it reads starts a lower-bound clock again.
 */
export function nextInferenceClock(clock: InferenceClock | null, inference: CallInference | null, nowMs: number): InferenceClock | null {
  if (inference === null) return null;
  if (clock === null) return { inference, sinceMs: nowMs, seenChange: false };
  if (clock.inference === inference) return clock;
  return { inference, sinceMs: nowMs, seenChange: true };
}

const UNKNOWN = "unknown";

/** The rows the details list shows for `f` at `nowMs`, given the page's inference clock. */
export function callDetails(f: CallFacts, clock: InferenceClock | null, nowMs: number): DetailRow[] {
  const stream = f.bridge?.stream ?? null;
  // The last state stays readable while the bridge is lost, marked as the last known.
  const state = f.bridge?.state ?? null;
  const stale = stream !== "open" && state !== null ? " (last known)" : "";
  const rows: DetailRow[] = [
    { label: "This page", value: f.voice },
    { label: "Laptop link", value: stream ?? "none from this phone outside a call" },
  ];
  if (state === null) {
    rows.push({ label: "Call", value: UNKNOWN });
    return rows;
  }
  const call = state.call;
  rows.push(
    { label: "Call", value: call.phase + stale },
    { label: "Media", value: (call.media ?? "none") + stale },
    { label: "Voice model", value: inferenceValue(call.phase, call.standby, clock, nowMs) + stale },
    { label: "Standby", value: (call.standby === undefined ? "not reported by this bridge" : call.standby.enabled ? "on" : "off") + stale },
  );
  if (call.phoneHandover !== undefined) rows.push({ label: "Phone handover", value: call.phoneHandover + stale });
  rows.push(
    { label: "Requests", value: requestsValue(state.agent.requests) + stale },
    { label: "Permission pending", value: (state.permission === null ? "no" : "yes") + stale },
    { label: "Muted", value: f.muted ? "yes" : "no" },
    { label: "Session", value: sessionValue(state.session) + stale },
    { label: "Features missing", value: missingFeatures(state.features) + stale },
  );
  return rows;
}

function inferenceValue(phase: CallPhase, standby: CallStandby | undefined, clock: InferenceClock | null, nowMs: number): string {
  if (phase !== "live") return "none (no live call)";
  if (standby === undefined) return "not reported by this bridge";
  const inference: CallInference = standby.paused ? "standby" : "active";
  if (clock?.inference !== inference) return inference;
  const seconds = Math.max(0, Math.floor((nowMs - clock.sinceMs) / 1000));
  return `${inference} for ${clock.seenChange ? "" : "at least "}${String(seconds)} s`;
}

function requestsValue(requests: readonly RequestInFlight[]): string {
  if (requests.length === 0) return "none";
  return requests.map((r) => `${r.id} ${r.delivery}`).join(", ");
}

function sessionValue(session: BridgeSessionState | null): string {
  if (session === null) return "none bound";
  return session.reachable ? session.label : `${session.label} (unreachable)`;
}

function missingFeatures(features: BridgeFeatures): string {
  const missing: string[] = [...features.voice.missing];
  if (!features.remoteLinks) missing.push("remote links");
  return missing.length === 0 ? "none" : missing.join(", ");
}
