/**
 * Tests for the agent data contract: a spoken request on its way into the agent session, a
 * verdict on a held permission request, and the names of a spoken request's delivery states.
 *
 * Delivery states follow the architecture design's agent contract (`queued → delivered →
 * taken-up → answered | undelivered`). Spoken requests queue and none is ever superseded, so
 * `superseded` is not a state; nor are the observability design's retired `posted` and
 * `stalled`.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("The agent contract")
 * @see https://code.claude.com/docs/en/hooks#permissionrequest-decision-control
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import {
  DELIVERY_STATES,
  REQUEST_DROPPED_REASON_MAX_CHARS,
  agentDescriptionSchema,
  agentEventSchema,
  deliveryStateSchema,
  permissionDecisionSchema,
  requestClaimSchema,
  requestClaimedSchema,
  requestDeliveredSchema,
  requestDroppedSchema,
  spokenRequestSchema,
  type AgentEvent,
  type DeliveryState,
  type PermissionDecision,
  type SpokenRequest,
} from "../src/index.js";

describe("delivery states", () => {
  it("are the five names of the agent contract, in order", () => {
    expect(DELIVERY_STATES).toEqual(["queued", "delivered", "taken-up", "answered", "undelivered"]);
    expectTypeOf<DeliveryState>().toEqualTypeOf<"queued" | "delivered" | "taken-up" | "answered" | "undelivered">();
  });

  it.each(["queued", "delivered", "taken-up", "answered", "undelivered"])("accepts %s", (state) => {
    expect(deliveryStateSchema.parse(state)).toBe(state);
  });

  // `unfinished` is only how a request ended (the session went away mid-turn), never a state a
  // request in flight is in.
  it.each(["superseded", "posted", "stalled", "unfinished"])("rejects %s, which is not a delivery state", (state) => {
    expect(deliveryStateSchema.safeParse(state).success).toBe(false);
  });
});

describe("spokenRequestSchema", () => {
  const REQUEST: SpokenRequest = {
    id: "d-42",
    text: '[agentvox · request d-42] Spoken request from Ada:\n"Run the tests."',
  };

  it("describes exactly the SpokenRequest type", () => {
    expectTypeOf<z.output<typeof spokenRequestSchema>>().toExtend<SpokenRequest>();
    expectTypeOf<SpokenRequest>().toExtend<z.output<typeof spokenRequestSchema>>();
  });

  it("round-trips a spoken request through JSON", () => {
    expect(spokenRequestSchema.parse(JSON.parse(JSON.stringify(REQUEST)))).toEqual(REQUEST);
  });

  it("rejects a request without its delegation id", () => {
    expect(spokenRequestSchema.safeParse({ text: REQUEST.text }).success).toBe(false);
  });
});

describe("permissionDecisionSchema", () => {
  it("describes exactly the PermissionDecision type", () => {
    expectTypeOf<z.output<typeof permissionDecisionSchema>>().toExtend<PermissionDecision>();
    expectTypeOf<PermissionDecision>().toExtend<z.output<typeof permissionDecisionSchema>>();
  });

  it("accepts allow, deny with its message, and passthrough", () => {
    expect(permissionDecisionSchema.parse({ behavior: "allow" })).toEqual({ behavior: "allow" });
    expect(permissionDecisionSchema.parse({ behavior: "deny", message: "not now" })).toEqual({
      behavior: "deny",
      message: "not now",
    });
    expect(permissionDecisionSchema.parse({ behavior: "passthrough" })).toEqual({ behavior: "passthrough" });
  });

  it("rejects a deny without its message, and an unknown behavior", () => {
    expect(permissionDecisionSchema.safeParse({ behavior: "deny" }).success).toBe(false);
    expect(permissionDecisionSchema.safeParse({ behavior: "ask" }).success).toBe(false);
  });
});

/**
 * Agent events, the adapter description and the claim-leg envelopes (Task 24 of the architecture
 * plan). Every expected value is written by hand from the plan's event table.
 *
 * @see ../../../docs/plans/2026-11-02-architecture-plan.md ("Task 24")
 */
const DESCRIPTION = {
  platform: "claude-code",
  session: { id: "s-1", label: "voice-claude", cwd: "/work/voice-claude", reachable: true, activitySeen: false },
  capabilities: { interrupt: true, permissionsByVoice: true },
} as const;

describe("agentEventSchema", () => {
  const valid: readonly (readonly [string, unknown])[] = [
    ["turn.started", { kind: "turn.started", requestId: "r-1" }],
    ["turn.started (typed prompt)", { kind: "turn.started", requestId: null }],
    ["turn.started (user command)", { kind: "turn.started", requestId: null, userCommand: true }],
    ["turn.finished", { kind: "turn.finished", finalText: "Done." }],
    ["tool.used", { kind: "tool.used", toolName: "Bash", summary: "ran the tests", bySubagent: false }],
    ["tool.used (by a subagent)", { kind: "tool.used", toolName: "Read", summary: "read src/a.ts", bySubagent: true }],
    ["permission.requested", { kind: "permission.requested", id: "p-1", toolName: "Bash", description: "rm -rf build" }],
    ["permission.withdrawn", { kind: "permission.withdrawn", id: "p-1" }],
    ["permission.withdrawn falling back to the terminal", { kind: "permission.withdrawn", id: "p-1", terminalPrompt: true }],
    ["agent.idle", { kind: "agent.idle", reason: "idle_prompt" }],
    ["agent.notice (permission)", { kind: "agent.notice", category: "permission", message: "waiting in the terminal" }],
    ["agent.notice (other)", { kind: "agent.notice", category: "other", message: "heads up" }],
    ["agent.changed", { kind: "agent.changed", description: DESCRIPTION }],
    ["request.taken-up", { kind: "request.taken-up", requestId: "r-1" }],
    ["request.reoffered", { kind: "request.reoffered", requestId: "r-1" }],
    ["request.dropped", { kind: "request.dropped", requestId: "r-1", reason: "the prompt was not empty" }],
  ];

  it.each(valid)("accepts %s", (_name, event) => {
    expect(agentEventSchema.parse(event)).toEqual(event);
  });

  it("covers the kinds of agent event", () => {
    const kinds = new Set(valid.map(([, e]) => (e as { kind: string }).kind));
    expect([...kinds].sort()).toEqual(
      [
        "agent.changed",
        "agent.idle",
        "agent.notice",
        "permission.requested",
        "permission.withdrawn",
        "request.dropped",
        "request.reoffered",
        "request.taken-up",
        "tool.used",
        "turn.finished",
        "turn.started",
      ].sort(),
    );
  });

  it("rejects a callback on a permission request, since an event is data", () => {
    const withCallback = { kind: "permission.requested", id: "p", toolName: "Bash", description: "d", resolve: () => undefined };
    expect(agentEventSchema.safeParse(withCallback).success).toBe(false);
  });

  it("rejects a sessionId on any event: an adapter represents one bound session", () => {
    expect(agentEventSchema.safeParse({ kind: "turn.finished", finalText: "hi", sessionId: "s-1" }).success).toBe(false);
  });

  it("refuses a say event: a reply is spoken only through the say route, which checks the call's reply token", () => {
    expect(agentEventSchema.safeParse({ kind: "say", text: "Hello." }).success).toBe(false);
  });

  it.each(["claude.stop", "turn.begun", "", "SAY"])("rejects the unknown kind %j", (kind) => {
    expect(agentEventSchema.safeParse({ kind, text: "x" }).success).toBe(false);
  });

  it("rejects extra fields", () => {
    expect(agentEventSchema.safeParse({ kind: "agent.idle", reason: "r", extra: 1 }).success).toBe(false);
  });

  it("rejects a closed notice category it does not know", () => {
    expect(agentEventSchema.safeParse({ kind: "agent.notice", category: "idle", message: "m" }).success).toBe(false);
  });

  it("rejects a tool.used that does not say whether a subagent ran it", () => {
    expect(agentEventSchema.safeParse({ kind: "tool.used", toolName: "Bash", summary: "ran the tests" }).success).toBe(false);
  });

  it("rejects a turn.started that omits requestId", () => {
    expect(agentEventSchema.safeParse({ kind: "turn.started" }).success).toBe(false);
  });

  it("validates the description nested in agent.changed", () => {
    const bad = { kind: "agent.changed", description: { ...DESCRIPTION, capabilities: { interrupt: true } } };
    expect(agentEventSchema.safeParse(bad).success).toBe(false);
  });

  it("is typed as the union of its kinds", () => {
    expectTypeOf<AgentEvent["kind"]>().toEqualTypeOf<
      | "turn.started"
      | "turn.finished"
      | "tool.used"
      | "permission.requested"
      | "permission.withdrawn"
      | "agent.idle"
      | "agent.notice"
      | "agent.changed"
      | "request.offered"
      | "request.taken-up"
      | "request.dropped"
      | "request.reoffered"
    >();
    // Readonly modifiers differ between the hand-written type and the inferred one, which
    // assignability ignores; each must accept the other.
    expectTypeOf<z.infer<typeof agentEventSchema>>().toExtend<AgentEvent>();
    expectTypeOf<AgentEvent>().toExtend<z.infer<typeof agentEventSchema>>();
  });
});

describe("agentDescriptionSchema", () => {
  it("accepts a full description", () => {
    expect(agentDescriptionSchema.parse(DESCRIPTION)).toEqual(DESCRIPTION);
  });

  it("accepts a null session id and cwd, as for an agent not yet bound to a session", () => {
    const unbound = { ...DESCRIPTION, session: { ...DESCRIPTION.session, id: null, cwd: null } };
    expect(agentDescriptionSchema.parse(unbound)).toEqual(unbound);
  });

  it.each(["interrupt", "permissionsByVoice"])("requires the %s capability", (key) => {
    const { [key as "interrupt"]: _omitted, ...rest } = DESCRIPTION.capabilities;
    expect(agentDescriptionSchema.safeParse({ ...DESCRIPTION, capabilities: rest }).success).toBe(false);
  });

  it("rejects extra fields", () => {
    expect(agentDescriptionSchema.safeParse({ ...DESCRIPTION, extra: true }).success).toBe(false);
  });
});

describe("the claim-leg envelopes", () => {
  it("accepts a claim, and rejects a missing session", () => {
    expect(requestClaimSchema.parse({ sessionId: "s-1" })).toEqual({ sessionId: "s-1" });
    expect(requestClaimSchema.safeParse({}).success).toBe(false);
  });

  it("accepts a claimed request or null", () => {
    expect(requestClaimedSchema.parse({ request: { id: "r-1", text: "hi" } })).toEqual({ request: { id: "r-1", text: "hi" } });
    expect(requestClaimedSchema.parse({ request: null })).toEqual({ request: null });
    expect(requestClaimedSchema.safeParse({ request: { id: "r-1", text: "hi", context: { rows: [], fallback: "full request" } } }).success).toBe(false);
  });

  it("accepts a delivered report", () => {
    expect(requestDeliveredSchema.parse({ sessionId: "s-1", requestId: "r-1" })).toEqual({ sessionId: "s-1", requestId: "r-1" });
    expect(requestDeliveredSchema.safeParse({ sessionId: "s-1" }).success).toBe(false);
  });

  it("accepts a dropped report with a reason of up to 500 characters, and rejects 501", () => {
    expect(REQUEST_DROPPED_REASON_MAX_CHARS).toBe(500);
    const ok = { sessionId: "s-1", requestId: "r-1", reason: "x".repeat(500) };
    expect(requestDroppedSchema.parse(ok)).toEqual(ok);
    expect(requestDroppedSchema.safeParse({ ...ok, reason: "x".repeat(501) }).success).toBe(false);
  });

  it("rejects extra fields on every envelope", () => {
    expect(requestClaimSchema.safeParse({ sessionId: "s", extra: 1 }).success).toBe(false);
    expect(requestClaimedSchema.safeParse({ request: null, extra: 1 }).success).toBe(false);
    expect(requestDeliveredSchema.safeParse({ sessionId: "s", requestId: "r", extra: 1 }).success).toBe(false);
    expect(requestDroppedSchema.safeParse({ sessionId: "s", requestId: "r", reason: "", extra: 1 }).success).toBe(false);
  });
});
