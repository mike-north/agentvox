/**
 * Tests for the bridge status contract: the `ServerStatus` the bridge publishes (to `/api/state`
 * and the phone's mailbox) and the schema every reader validates it
 * with. The type and the schema must describe the same value, in both directions.
 *
 * @see https://zod.dev/api#objects (unknown keys are stripped; every declared key is required)
 * @see https://vitest.dev/api/expect-typeof
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import { serverStatusSchema, type MailboxStatus, type ServerStatus } from "../src/index.js";

/** A status with every field set, as a bridge bound to a session with a call up would publish it. */
const FULL_STATUS: ServerStatus = {
  boundSession: { label: "demo", cwd: "/work/demo", sessionId: "s-1" },
  sessionReachable: true,
  voiceConnected: true,
  voiceMuted: true,
  activeDelegationId: "d_1",
  pendingPermission: { requestId: "r1", toolName: "Bash", description: "run tests" },
  hooksSeen: true,
  mailbox: {
    pending: { id: "mb_1", expiresAt: "2024-01-15T10:45:00.000Z" },
    remoteLive: false,
  },
};

describe("serverStatusSchema", () => {
  it("describes exactly the ServerStatus type", () => {
    expectTypeOf<z.output<typeof serverStatusSchema>>().toExtend<ServerStatus>();
    expectTypeOf<ServerStatus>().toExtend<z.output<typeof serverStatusSchema>>();
    expectTypeOf<NonNullable<ServerStatus["mailbox"]>>().toEqualTypeOf<MailboxStatus>();
  });

  it("accepts a status with every field set", () => {
    expect(serverStatusSchema.parse(FULL_STATUS)).toEqual(FULL_STATUS);
  });

  it("accepts a bridge with no session, call or mailbox", () => {
    const idle: ServerStatus = {
      ...FULL_STATUS,
      boundSession: null,
      sessionReachable: false,
      voiceConnected: false,
      voiceMuted: false,
      activeDelegationId: null,
      pendingPermission: null,
      hooksSeen: false,
      mailbox: null,
    };
    expect(serverStatusSchema.parse(idle)).toEqual(idle);
  });

  it("drops a pending link's link, which status never carries", () => {
    const withLink = {
      ...FULL_STATUS,
      mailbox: { pending: { id: "mb_1", link: "https://bucket.example/p#m=k", expiresAt: "2024-01-15T10:45:00.000Z" }, remoteLive: false },
    };
    expect(JSON.stringify(serverStatusSchema.parse(withLink))).not.toContain("#m=");
  });

  it("rejects a status that does not say whether the session is reachable", () => {
    const { sessionReachable: _omitted, ...withoutReachable } = FULL_STATUS;
    expect(serverStatusSchema.safeParse(withoutReachable).success).toBe(false);
  });
});
