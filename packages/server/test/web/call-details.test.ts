/**
 * The companion page's debug details: which facts the list shows, in what words, and that it
 * carries nothing secret. Expected values follow the call state brief's list (call phase, media,
 * inference and how long it has held, requests in flight with delivery state, permission pending
 * yes/no, muted, bound session label, missing bridge features; no secrets, reply tokens or link).
 */
import type { BridgeState, CallStandby } from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import { callDetails, nextInferenceClock, type DetailRow, type InferenceClock } from "../../src/web/call-details.js";
import type { CallFacts } from "../../src/web/call-view.js";

const SESSION = { agent: "claude-code", label: "agentvox", cwd: "/repo", id: "s-1", bindingGeneration: 3, reachable: true, activitySeen: true } as const;

const AWAKE: CallStandby = { enabled: true, paused: false, waitingNotes: 0, savings: null };
const PAUSED: CallStandby = { ...AWAKE, paused: true };

const STATE: BridgeState = {
  call: { phase: "live", media: "laptop", placement: null, standby: AWAKE },
  muted: false,
  session: SESSION,
  agent: { requests: [], lastEnded: null },
  permission: null,
  remoteLink: { id: "m-1", expiresAt: "2026-12-04T12:00:00.000Z" },
  features: { remoteLinks: true, voice: { missing: [] } },
};

const FACTS: CallFacts = {
  mode: "local",
  voice: "live",
  microphone: "on",
  microphoneProblem: null,
  peer: "ok",
  muted: false,
  speaking: null,
  needsAudioTap: false,
  error: null,
  bridge: { stream: "open", state: STATE },
  page: "active",
  endedHow: null,
  endedDetail: null,
  linkSpent: false,
  linkRefused: null,
  muteSyncing: false,
};

const T0 = 1_700_000_000_000;

function withState(patch: Partial<BridgeState>, call: Partial<BridgeState["call"]> = {}): CallFacts {
  return { ...FACTS, bridge: { stream: "open", state: { ...STATE, ...patch, call: { ...STATE.call, ...call } } } };
}

function value(rows: readonly DetailRow[], label: string): string | undefined {
  return rows.find((row) => row.label === label)?.value;
}

describe("callDetails", () => {
  it("lists every fact of a quiet live call in order", () => {
    const clock: InferenceClock = { inference: "active", sinceMs: T0, seenChange: true };
    expect(callDetails(FACTS, clock, T0 + 12_400)).toEqual([
      { label: "This page", value: "live" },
      { label: "Laptop link", value: "open" },
      { label: "Call", value: "live" },
      { label: "Media", value: "laptop" },
      { label: "Voice model", value: "active for 12 s" },
      { label: "Standby", value: "on" },
      { label: "Requests", value: "none" },
      { label: "Permission pending", value: "no" },
      { label: "Muted", value: "no" },
      { label: "Session", value: "agentvox" },
      { label: "Features missing", value: "none" },
    ]);
  });

  it("says the time is a lower bound when the page found the state already set", () => {
    const clock: InferenceClock = { inference: "standby", sinceMs: T0, seenChange: false };
    expect(value(callDetails(withState({}, { standby: PAUSED }), clock, T0 + 40_000), "Voice model")).toBe("standby for at least 40 s");
  });

  it("shows the state without a time when the clock is for another state", () => {
    const clock: InferenceClock = { inference: "active", sinceMs: T0, seenChange: true };
    expect(value(callDetails(withState({}, { standby: PAUSED }), clock, T0 + 5_000), "Voice model")).toBe("standby");
  });

  it("says when there is no live call to have inference, and when the bridge does not report it", () => {
    const idle = { ...FACTS, bridge: { stream: "open", state: { ...STATE, call: { phase: "idle", media: null, placement: null } } } } as const;
    expect(value(callDetails(idle, null, T0), "Voice model")).toBe("none (no live call)");
    const { standby: _standby, ...olderCall } = STATE.call;
    expect(value(callDetails({ ...FACTS, bridge: { stream: "open", state: { ...STATE, call: olderCall } } }, null, T0), "Voice model")).toBe(
      "not reported by this bridge",
    );
  });

  it("says whether the call may pause at all", () => {
    expect(value(callDetails(withState({}, { standby: { ...AWAKE, enabled: false } }), null, T0), "Standby")).toBe("off");
    expect(value(callDetails(withState({}, { standby: PAUSED }), null, T0), "Standby")).toBe("on");
  });

  it("lists requests in flight by id with their delivery state", () => {
    const facts = withState({ agent: { requests: [{ id: "r-1", delivery: "taken-up" }, { id: "r-2", delivery: "queued" }], lastEnded: null } });
    expect(value(callDetails(facts, null, T0), "Requests")).toBe("r-1 taken-up, r-2 queued");
  });

  it("says only whether a permission is pending, never its tool or command", () => {
    const rows = callDetails(withState({ permission: { id: "p-1", toolName: "Bash", description: "cat ~/.agentvox/.env" } }), null, T0);
    expect(value(rows, "Permission pending")).toBe("yes");
    const text = JSON.stringify(rows);
    expect(text).not.toContain("Bash");
    expect(text).not.toContain(".env");
  });

  it("never shows the remote link, its id or the session's id and directory", () => {
    const text = JSON.stringify(callDetails(FACTS, null, T0));
    expect(text).not.toContain("m-1");
    expect(text).not.toContain("s-1");
    expect(text).not.toContain("/repo");
  });

  it("shows the page's own mute, an unreachable or missing session, and missing features by name", () => {
    expect(value(callDetails({ ...FACTS, muted: true }, null, T0), "Muted")).toBe("yes");
    expect(value(callDetails(withState({ session: { ...SESSION, reachable: false } }), null, T0), "Session")).toBe("agentvox (unreachable)");
    expect(value(callDetails(withState({ session: null }), null, T0), "Session")).toBe("none bound");
    const missing = withState({ features: { remoteLinks: false, voice: { missing: ["OPENAI_API_KEY"] } } });
    expect(value(callDetails(missing, null, T0), "Features missing")).toBe("OPENAI_API_KEY, remote links");
  });

  it("shows a pending phone handover only when the bridge reports one", () => {
    expect(value(callDetails(FACTS, null, T0), "Phone handover")).toBeUndefined();
    expect(value(callDetails(withState({}, { phoneHandover: "pending" }), null, T0), "Phone handover")).toBe("pending");
  });

  it("marks every bridge fact as last known while the laptop is unreachable", () => {
    const rows = callDetails({ ...FACTS, bridge: { stream: "lost", state: STATE } }, null, T0);
    expect(value(rows, "Laptop link")).toBe("lost");
    expect(value(rows, "Call")).toBe("live (last known)");
    expect(value(rows, "Session")).toBe("agentvox (last known)");
    expect(value(rows, "Muted")).toBe("no");
  });

  it("says the call is unknown before the bridge has sent a state, and on the phone outside a call", () => {
    expect(callDetails({ ...FACTS, bridge: { stream: "waiting", state: null } }, null, T0)).toEqual([
      { label: "This page", value: "live" },
      { label: "Laptop link", value: "waiting" },
      { label: "Call", value: "unknown" },
    ]);
    expect(callDetails({ ...FACTS, mode: "remote", voice: "idle", bridge: null }, null, T0)).toEqual([
      { label: "This page", value: "idle" },
      { label: "Laptop link", value: "none from this phone outside a call" },
      { label: "Call", value: "unknown" },
    ]);
  });
});

describe("nextInferenceClock", () => {
  it("starts a lower-bound clock for the first state it reads", () => {
    expect(nextInferenceClock(null, "standby", T0)).toEqual({ inference: "standby", sinceMs: T0, seenChange: false });
  });

  it("keeps the clock while the state holds", () => {
    const clock: InferenceClock = { inference: "active", sinceMs: T0, seenChange: false };
    expect(nextInferenceClock(clock, "active", T0 + 9_000)).toBe(clock);
  });

  it("restarts an exact clock when the state changes", () => {
    const clock: InferenceClock = { inference: "active", sinceMs: T0, seenChange: false };
    expect(nextInferenceClock(clock, "standby", T0 + 9_000)).toEqual({ inference: "standby", sinceMs: T0 + 9_000, seenChange: true });
  });

  it("clears when there is no state, so a later call starts a lower-bound clock again", () => {
    const clock: InferenceClock = { inference: "standby", sinceMs: T0, seenChange: true };
    expect(nextInferenceClock(clock, null, T0 + 1)).toBeNull();
  });
});
