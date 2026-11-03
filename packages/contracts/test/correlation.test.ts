/**
 * Tests for the correlation id contract: the fixed id names every event carries.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.1, correlation ids)
 * @see ../../../docs/plans/2026-11-02-architecture-plan.md (global constraints: the id names)
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import { CORRELATION_ID_NAMES, correlationIdsSchema, type CorrelationIds } from "../src/index.js";

describe("correlationIdsSchema", () => {
  it("describes exactly the CorrelationIds type", () => {
    expectTypeOf<z.output<typeof correlationIdsSchema>>().toExtend<CorrelationIds>();
    expectTypeOf<CorrelationIds>().toExtend<z.output<typeof correlationIdsSchema>>();
  });

  it("names the eight ids the plan fixes, request and surface spelled the architecture's way", () => {
    expect(CORRELATION_ID_NAMES).toEqual(["run", "session", "call", "surface", "request", "permission", "mailbox", "command"]);
  });

  it("accepts any subset of the ids", () => {
    expect(correlationIdsSchema.parse({})).toEqual({});
    expect(correlationIdsSchema.parse({ request: "item_1", call: "live_1" })).toEqual({ request: "item_1", call: "live_1" });
  });

  it("rejects an unknown id name, such as the observability draft's `delegation`", () => {
    expect(correlationIdsSchema.safeParse({ delegation: "item_1" }).success).toBe(false);
  });

  it("rejects an empty id", () => {
    expect(correlationIdsSchema.safeParse({ session: "" }).success).toBe(false);
  });
});
