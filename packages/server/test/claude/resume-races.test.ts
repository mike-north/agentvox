/**
 * A confirmed resume must restore delivery, and reports captured before a move must not
 * displace that move. All identities are fixtures and every external dependency is injected.
 * @see https://github.com/mike-north/agentvox/pull/124 (resume and truthful delivery promises)
 */
import { describe, expect, it, vi } from "vitest";
import { ClaudeCodeAdapter } from "../../src/claude/adapter.js";
import { SessionReports } from "../../src/claude/session-report.js";

const session = { sessionId: "conversation", socketPath: "/fixture/123.sock", token: "fixture-only", cwd: "/fixture", label: "fixture", interrupt: { kind: "none" as const } };

describe("resume confirmation and report ordering", () => {
  it.each(["/fixture/123.sock", "/fixture/456.sock"])("restores claims when the same conversation reports %s after retirement", async (socketPath) => {
    let lookups = 0;
    const adapter = new ClaudeCodeAdapter({
      session, moduleReported: true, userName: () => null,
      watchPresence: () => () => undefined,
      relocate: () => { lookups += 1; return Promise.resolve({ ...session, socketPath }); },
    });
    try {
      adapter.retireSession();
      await adapter.post({ id: "request-after-resume", exchange: [{ speaker: "user", text: "fixture request" }] });
      adapter.sessionReported();
      await vi.waitFor(() => { expect(lookups).toBe(1); expect(adapter.session.socketPath).toBe(socketPath); });
      expect(adapter.claim("conversation")?.id).toBe("request-after-resume");
    } finally { adapter.close(); }
  });

  it("reoffers a late mismatch after the same id resumes", async () => {
    const adapter = new ClaudeCodeAdapter({
      session, moduleReported: true, userName: () => null,
      watchPresence: () => () => undefined, relocate: () => Promise.resolve(session),
    });
    try {
      await adapter.post({ id: "late-mismatch", exchange: [{ speaker: "user", text: "fixture" }] });
      expect(adapter.claim("conversation")?.id).toBe("late-mismatch");
      adapter.retireSession();
      adapter.sessionReported();
      await vi.waitFor(() => { expect(adapter.isBoundSession("conversation", "/fixture")).toBe(true); });
      expect(adapter.sessionChanged({ sessionId: "conversation", requestId: "late-mismatch", reason: "session-changed" })).toBe(true);
      expect(adapter.claim("conversation")?.id).toBe("late-mismatch");
    } finally { adapter.close(); }
  });

  it("holds a returned claim until a newer report is adopted", async () => {
    let release: (value: typeof session) => void = () => { throw new Error("lookup did not start"); };
    const pending = new Promise<typeof session>((resolve) => { release = resolve; });
    const adapter = new ClaudeCodeAdapter({
      session, moduleReported: true, userName: () => null,
      watchPresence: () => () => undefined, relocate: () => pending,
    });
    try {
      await adapter.post({ id: "pending-resume", exchange: [{ speaker: "user", text: "fixture" }] });
      expect(adapter.claim("conversation")?.id).toBe("pending-resume");
      adapter.sessionReported();
      expect(adapter.sessionChanged({ sessionId: "conversation", requestId: "pending-resume", reason: "session-changed" })).toBe(true);
      expect(adapter.claim("conversation")).toBeNull();
      release(session);
      await vi.waitFor(() => { expect(adapter.claim("conversation")?.id).toBe("pending-resume"); });
    } finally { adapter.close(); }
  });

  it("does not let a delayed same-id lookup reconfirm a newer retirement", async () => {
    let release: (value: typeof session) => void = () => { throw new Error("lookup did not start"); };
    const pending = new Promise<typeof session>((resolve) => { release = resolve; });
    const adapter = new ClaudeCodeAdapter({
      session, moduleReported: true, userName: () => null,
      watchPresence: () => () => undefined, relocate: () => pending,
    });
    try {
      adapter.retireSession();
      await adapter.post({ id: "held", exchange: [{ speaker: "user", text: "fixture" }] });
      adapter.sessionReported();
      adapter.retireSession();
      release(session);
      await vi.waitFor(() => { expect(adapter.claim("conversation")).toBeNull(); });
      await Promise.resolve();
      expect(adapter.claim("conversation")).toBeNull();
    } finally { adapter.close(); }
  });

  it("does not replace a resumed inbox with an earlier report still validating on the previous socket", async () => {
    let release: () => void = () => undefined;
    const pending = new Promise<number>((resolve) => { release = () => { resolve(123); }; });
    let hold = false;
    const reports = new SessionReports((path) => hold && path === session.socketPath ? pending : Promise.resolve(456));
    const report = (socketPath: string, sequence: number) => ({ sessionId: session.sessionId, cwd: session.cwd, socketPath, token: session.token, sequence });
    await reports.put(report(session.socketPath, 1));
    hold = true;
    const stale = reports.put(report(session.socketPath, 2));
    await reports.put(report("/fixture/456.sock", 1));
    release();
    await stale.catch(() => undefined);
    expect(reports.get("conversation")?.socketPath).toBe("/fixture/456.sock");
  });
});
