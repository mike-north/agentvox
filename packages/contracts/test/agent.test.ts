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
  deliveryStateSchema,
  permissionDecisionSchema,
  spokenRequestSchema,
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

  it.each(["superseded", "posted", "stalled"])("rejects %s, which is not a delivery state", (state) => {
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
