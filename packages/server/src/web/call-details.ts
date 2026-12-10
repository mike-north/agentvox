/**
 * Selects the diagnostic facts shown by the call's collapsed disclosure. The explicit rows keep
 * credentials, transcript text and permission descriptions out of the list.
 */
import { ownCallState, type CallFacts } from "./call-view.js";

/** A name and its display value in the call diagnostics. */
export interface DetailRow {
  readonly label: string;
  readonly value: string;
}

/** Describes this page's media and the bridge state it can currently attribute to that call. */
export function callDetails(facts: CallFacts): DetailRow[] {
  const rows: DetailRow[] = [
    { label: "This page", value: facts.voice },
    { label: "Laptop link", value: facts.bridge?.stream ?? "none" },
    { label: "Muted", value: facts.muted ? "yes" : "no" },
  ];
  const state = ownCallState(facts);
  if (state === null) return rows;
  const { call, agent, session, features } = state;
  const missing: string[] = [...features.voice.missing];
  if (!features.remoteLinks) missing.push("remote links");
  rows.push(
    { label: "Call", value: call.phase },
    { label: "Media", value: call.media ?? "none" },
    { label: "Standby", value: call.standby === undefined ? "unknown" : call.standby.paused ? "paused" : call.standby.enabled ? "on" : "off" },
  );
  if (call.phoneHandover !== undefined) rows.push({ label: "Phone handover", value: call.phoneHandover });
  rows.push(
    { label: "Requests", value: agent.requests.map(({ id, delivery }) => `${id} ${delivery}`).join(", ") || "none" },
    { label: "Permission pending", value: state.permission === null ? "no" : "yes" },
    { label: "Session", value: session === null ? "none bound" : session.label + (session.reachable ? "" : " (unreachable)") },
    { label: "Features missing", value: missing.join(", ") || "none" },
  );
  return rows;
}
