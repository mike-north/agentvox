/**
 * Exercises shell request ownership and FIFO delivery at the agent adapter seam. The intended
 * behavior is specified in the shell session design, independent of HTTP or CLI transport.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { describe, expect, it } from "vitest";
import { ShellAgentAdapter } from "../../src/shell/adapter.js";

describe("ShellAgentAdapter", () => {
  const request = (id: string) => ({ id, exchange: [{ speaker: "user" as const, text: id }] });

  it("claims the oldest request once and reports a turn", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const events: string[] = [];
    adapter.events.subscribe((event) => events.push(event.kind));
    await adapter.post(request("first"));
    await adapter.post(request("second"));
    expect(adapter.queuedCount).toBe(2);
    expect(await adapter.listen("session-a", 10)).toEqual({ outcome: "request", request: request("first") });
    expect(adapter.queuedCount).toBe(1);
    expect(await adapter.listen("session-a", 10)).toEqual({ outcome: "already-listening" });
    adapter.finishTurn();
    expect(await adapter.listen("session-a", 10)).toEqual({ outcome: "request", request: request("second") });
    expect(events).toContain("request.taken-up");
    adapter.close();
  });

  it("waits without consuming a request on timeout or a wrong session", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    expect(adapter.readyForRequest).toBe(false);
    expect(await adapter.listen("session-b", 10)).toEqual({ outcome: "wrong-session" });
    const waiting = adapter.listen("session-a", 100);
    expect(adapter.waiting).toBe(true);
    expect(adapter.readyForRequest).toBe(true);
    await adapter.post(request("first"));
    expect(await waiting).toEqual({ outcome: "request", request: request("first") });
    expect(adapter.readyForRequest).toBe(false);
    adapter.finishTurn();
    expect(await adapter.listen("session-a", 1)).toEqual({ outcome: "timeout" });
    expect(adapter.waiting).toBe(false);
    expect(adapter.readyForRequest).toBe(false);
    adapter.close();
  });

  it("closes the listener and refuses stale sessions", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const waiting = adapter.listen("session-a", 100);
    adapter.close();
    expect(await waiting).toEqual({ outcome: "wrong-session" });
    expect(await adapter.listen("session-a", 1)).toEqual({ outcome: "wrong-session" });
    await expect(adapter.post(request("late"))).rejects.toThrow("ended");
  });

  it("leaves a later request queued after the listener disconnects", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const controller = new AbortController();
    const waiting = adapter.listen("session-a", 100, controller.signal);
    controller.abort();
    expect(await waiting).toEqual({ outcome: "cancelled" });
    await adapter.post(request("after-disconnect"));
    expect(adapter.queuedCount).toBe(1);
    expect(await adapter.listen("session-a", 0)).toEqual({ outcome: "request", request: request("after-disconnect") });
    adapter.close();
  });

  it("does not deliver a duplicate or claim reentrantly during a take-up notification", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const waiting = adapter.listen("session-a", 100);
    adapter.events.subscribe((event) => {
      if (event.kind === "request.taken-up") void adapter.post(request("second"));
    });
    await adapter.post(request("first"));
    expect(await waiting).toEqual({ outcome: "request", request: request("first") });
    await adapter.post(request("first"));
    expect(adapter.queuedCount).toBe(1);
    adapter.finishTurn();
    expect(await adapter.listen("session-a", 10)).toEqual({ outcome: "request", request: request("second") });
    adapter.close();
  });
});
