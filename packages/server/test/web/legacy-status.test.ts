/**
 * Tests for the read-side adapter that turns the bridge's legacy `ServerStatus` (the event
 * stream's status and the phone's sealed mailbox status) into the `BridgeState` the page renders
 * from. Each expected value follows the plan's field-by-field mapping, written by hand.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 16, `bridgeStateFromStatus`)
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Domain state")
 */
import { describe, expect, it } from "vitest";
import { bridgeStateSchema, type ServerStatus } from "@agtvox/contracts";
import { bridgeStateFromStatus } from "../../src/web/legacy-status.js";

const UNBOUND_IDLE: ServerStatus = {
  boundSession: null,
  sessionReachable: false,
  voiceConnected: false,
  voiceMuted: false,
  activeDelegationId: null,
  pendingPermission: null,
  hooksSeen: false,
  mailbox: null,
};

const BUSY_LIVE: ServerStatus = {
  boundSession: { label: "agentvox", cwd: "/repo", sessionId: "s-1" },
  sessionReachable: true,
  voiceConnected: true,
  voiceMuted: true,
  activeDelegationId: "d-7",
  pendingPermission: { requestId: "p-2", toolName: "Bash", description: "run tests" },
  hooksSeen: true,
  mailbox: {
    pending: { id: "m-1", link: "https://example.test/r#not-a-real-key", expiresAt: "2026-11-02T10:05:00.000Z" },
    remoteLive: false,
  },
};

describe("bridgeStateFromStatus", () => {
  it("maps an idle, unbound bridge to an idle call with nothing in flight", () => {
    expect(bridgeStateFromStatus(UNBOUND_IDLE, "laptop")).toEqual({
      call: { phase: "idle", media: null },
      muted: false,
      session: null,
      agent: { requests: [], lastEnded: null },
      permission: null,
      remoteLink: null,
      features: { remoteLinks: false },
    });
  });

  it("maps a configured mailbox to the remote links feature, whether or not a link is pending", () => {
    expect(bridgeStateFromStatus(BUSY_LIVE, "laptop").features).toEqual({ remoteLinks: true });
    expect(bridgeStateFromStatus({ ...BUSY_LIVE, mailbox: { pending: null, remoteLive: false } }, "laptop").features).toEqual({
      remoteLinks: true,
    });
    expect(bridgeStateFromStatus(UNBOUND_IDLE, "laptop").features).toEqual({ remoteLinks: false });
  });

  it("maps voiceConnected to a live call carried by the given media", () => {
    expect(bridgeStateFromStatus(BUSY_LIVE, "laptop").call).toEqual({ phase: "live", media: "laptop" });
    expect(bridgeStateFromStatus(BUSY_LIVE, "phone").call).toEqual({ phase: "live", media: "phone" });
  });

  it("gives an idle call no media, whatever media is passed", () => {
    expect(bridgeStateFromStatus(UNBOUND_IDLE, "phone").call).toEqual({ phase: "idle", media: null });
  });

  it("maps voiceMuted to muted", () => {
    expect(bridgeStateFromStatus(BUSY_LIVE, "laptop").muted).toBe(true);
    expect(bridgeStateFromStatus({ ...BUSY_LIVE, voiceMuted: false }, "laptop").muted).toBe(false);
  });

  it("maps the bound session, its reachability and hooksSeen to a claude-code session", () => {
    expect(bridgeStateFromStatus(BUSY_LIVE, "laptop").session).toEqual({
      agent: "claude-code",
      label: "agentvox",
      cwd: "/repo",
      id: "s-1",
      reachable: true,
      activitySeen: true,
    });
    const quiet = { ...BUSY_LIVE, sessionReachable: false, hooksSeen: false, boundSession: { label: "x", cwd: null, sessionId: null } };
    expect(bridgeStateFromStatus(quiet, "laptop").session).toEqual({
      agent: "claude-code",
      label: "x",
      cwd: null,
      id: null,
      reachable: false,
      activitySeen: false,
    });
  });

  it("maps the active delegation to one request in flight, delivered, and nothing ended", () => {
    expect(bridgeStateFromStatus(BUSY_LIVE, "laptop").agent).toEqual({
      requests: [{ id: "d-7", delivery: "delivered" }],
      lastEnded: null,
    });
  });

  it("maps the pending permission's requestId to the permission id", () => {
    expect(bridgeStateFromStatus(BUSY_LIVE, "laptop").permission).toEqual({ id: "p-2", toolName: "Bash", description: "run tests" });
  });

  it("maps a pending remote link to its id and expiry, never the link", () => {
    const state = bridgeStateFromStatus(BUSY_LIVE, "laptop");
    expect(state.remoteLink).toEqual({ id: "m-1", expiresAt: "2026-11-02T10:05:00.000Z" });
    expect(JSON.stringify(state)).not.toContain("not-a-real-key");
  });

  it("maps a mailbox with nothing pending to no remote link", () => {
    const none = { ...BUSY_LIVE, mailbox: { pending: null, remoteLive: true } };
    expect(bridgeStateFromStatus(none, "phone").remoteLink).toBeNull();
  });

  it("produces states the strict bridge state schema accepts", () => {
    expect(bridgeStateSchema.safeParse(bridgeStateFromStatus(UNBOUND_IDLE, "laptop")).success).toBe(true);
    expect(bridgeStateSchema.safeParse(bridgeStateFromStatus(BUSY_LIVE, "laptop")).success).toBe(true);
    expect(bridgeStateSchema.safeParse(bridgeStateFromStatus(BUSY_LIVE, "phone")).success).toBe(true);
  });
});
