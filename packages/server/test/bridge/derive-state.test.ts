/**
 * Deriving the surface contract's `BridgeState` from the bridge's own records.
 *
 * Expected values follow the architecture design's "Domain state" section and the plan's Task 10,
 * written by hand.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Domain state")
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 10)
 */
import { bridgeStateSchema } from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import { deriveBridgeState, type BridgeStateInput } from "../../src/bridge/derive-state.js";

/** A bridge with nothing going on: bound to no session, no call, no requests. */
const QUIET: BridgeStateInput = {
  tcp: "listening",
  agent: "claude-code",
  bound: null,
  sessionReachable: false,
  activitySeen: false,
  callPhase: "idle",
  callMedia: null,
  placement: null,
  tokenGeneration: 0,
  inference: null,
  phoneHandover: null,
  muted: false,
  requests: [],
  lastEndedRequest: null,
  movedFrom: null,
  pendingPermission: null,
  pendingLink: null,
  remoteLinksConfigured: false,
  voiceMissing: [],
};

describe("deriveBridgeState", () => {
  it("maps a quiet, unbound bridge", () => {
    expect(deriveBridgeState(QUIET)).toEqual({
      tcp: "listening",
      call: { phase: "idle", media: null, placement: null, tokenGeneration: 0 },
      muted: false,
      session: null,
      agent: { requests: [], lastEnded: null, movedFrom: null },
      permission: null,
      remoteLink: null,
      features: { remoteLinks: false, voice: { missing: [] } },
    });
  });

  it("serializes an optional drop before the remaining call fields", () => {
    expect(JSON.stringify(deriveBridgeState(QUIET).call))
      .toBe('{"tokenGeneration":0,"phase":"idle","media":null,"placement":null}');
    expect(JSON.stringify(deriveBridgeState({ ...QUIET, dropped: "expired" }).call))
      .toBe('{"dropped":"expired","tokenGeneration":0,"phase":"idle","media":null,"placement":null}');
  });

  it("says remote links are a feature exactly when the bridge has them configured", () => {
    expect(deriveBridgeState({ ...QUIET, remoteLinksConfigured: true }).features).toEqual({ remoteLinks: true, voice: { missing: [] } });
    expect(deriveBridgeState(QUIET).features).toEqual({ remoteLinks: false, voice: { missing: [] } });
  });

  it("maps a phone-owned live call", () => {
    const state = deriveBridgeState({ ...QUIET, callPhase: "live", callMedia: "phone" });
    // A live call is awake until its session reports a pause.
    expect(state.call).toEqual({ phase: "live", media: "phone", placement: null, tokenGeneration: 0, inference: "active" });
  });

  it("maps a bound session with its platform, reachability and activity", () => {
    const state = deriveBridgeState({
      ...QUIET,
      bound: { label: "demo", cwd: "/work/demo", sessionId: "s-1", bindingGeneration: 1 },
      sessionReachable: true,
      activitySeen: true,
    });
    expect(state.session).toEqual({
      agent: "claude-code",
      label: "demo",
      cwd: "/work/demo",
      id: "s-1",
      bindingGeneration: 1,
      reachable: true,
      activitySeen: true,
    });
  });

  it("does not report a mute with no call up (today's voiceMuted rule)", () => {
    expect(deriveBridgeState({ ...QUIET, muted: true, callPhase: "idle" }).muted).toBe(false);
  });

  it("reports a mute pressed while the call is still connecting", () => {
    expect(deriveBridgeState({ ...QUIET, muted: true, callPhase: "connecting", callMedia: "laptop" }).muted).toBe(true);
  });

  it("reports a mute on a live call", () => {
    expect(deriveBridgeState({ ...QUIET, muted: true, callPhase: "live", callMedia: "laptop" }).muted).toBe(true);
  });

  it("passes requests in flight through unchanged, and no ended request as null", () => {
    const state = deriveBridgeState({ ...QUIET, requests: [{ id: "r1", delivery: "delivered" }] });
    expect(state.agent).toEqual({ requests: [{ id: "r1", delivery: "delivered" }], lastEnded: null, movedFrom: null });
  });

  it("reports inference only for a live call, awake until the session reports a pause", () => {
    const live = { ...QUIET, callPhase: "live", callMedia: "laptop" } as const;
    expect(deriveBridgeState(live).call.inference).toBe("active");
    expect(deriveBridgeState({ ...live, inference: "standby" }).call.inference).toBe("standby");
    expect(deriveBridgeState({ ...live, inference: "active" }).call.inference).toBe("active");
    // Bug guard: a standby left from a call that is ending, starting or gone is not shown.
    for (const callPhase of ["idle", "connecting", "ending"] as const) {
      expect(deriveBridgeState({ ...QUIET, callPhase, inference: "standby" }).call).not.toHaveProperty("inference");
    }
    expect(bridgeStateSchema.safeParse(deriveBridgeState({ ...live, inference: "standby" })).success).toBe(true);
  });

  it("reports a pending phone handover only while the laptop holds a live call", () => {
    const live = { ...QUIET, callPhase: "live", callMedia: "laptop", phoneHandover: "pending" } as const;
    expect(deriveBridgeState(live).call.phoneHandover).toBe("pending");
    expect(deriveBridgeState({ ...live, phoneHandover: null }).call).not.toHaveProperty("phoneHandover");
    expect(deriveBridgeState({ ...live, callMedia: "phone" }).call).not.toHaveProperty("phoneHandover");
    expect(deriveBridgeState({ ...live, callPhase: "ending" }).call).not.toHaveProperty("phoneHandover");
    expect(bridgeStateSchema.safeParse(deriveBridgeState(live)).success).toBe(true);
  });

  it("passes the last ended request through", () => {
    const state = deriveBridgeState({ ...QUIET, lastEndedRequest: { id: "r0", delivery: "undelivered" } });
    expect(state.agent.lastEnded).toEqual({ id: "r0", delivery: "undelivered" });
  });

  it("passes the session the call moved from through, and validates against the contract", () => {
    const state = deriveBridgeState({ ...QUIET, movedFrom: { label: "other-repo", request: "r9", status: "handed-over" } });
    expect(state.agent.movedFrom).toEqual({ label: "other-repo", request: "r9", status: "handed-over" });
    expect(bridgeStateSchema.parse(state)).toEqual(state);
  });

  it("maps a pending permission by its request id", () => {
    const state = deriveBridgeState({
      ...QUIET,
      pendingPermission: { requestId: "perm-1", toolName: "Bash", description: "run the tests" },
    });
    expect(state.permission).toEqual({ id: "perm-1", toolName: "Bash", description: "run the tests" });
  });

  it("carries the pending remote link's id and expiry only", () => {
    const state = deriveBridgeState({ ...QUIET, pendingLink: { id: "m1", expiresAt: "2026-11-02T19:16:13.412Z" } });
    expect(state.remoteLink).toEqual({ id: "m1", expiresAt: "2026-11-02T19:16:13.412Z" });
  });

  it("never copies a link into state, even if the caller's record carries one", () => {
    const record = { id: "m1", expiresAt: "2026-11-02T19:16:13.412Z", link: "https://b.example/p#m=key-not-real" };
    const state = deriveBridgeState({ ...QUIET, pendingLink: record });
    expect(JSON.stringify(state)).not.toContain("key-not-real");
    expect(bridgeStateSchema.safeParse(state).success).toBe(true);
  });
});
