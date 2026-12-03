/**
 * Exercises shell request ownership and FIFO delivery at the agent adapter seam. The intended
 * behavior is specified in the shell session design, independent of HTTP or CLI transport.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { describe, expect, it, vi } from "vitest";
import { ShellAgentAdapter } from "../../src/shell/adapter.js";

describe("ShellAgentAdapter", () => {
  function acknowledge(adapter: ShellAgentAdapter, result: Awaited<ReturnType<ShellAgentAdapter["listen"]>>, id: string): void {
    expect(result).toMatchObject({ outcome: "request", request: request(id) });
    if (result.outcome !== "request") throw new Error("missing reservation");
    expect(adapter.receive(result.claimId, id)).toBe(true);
  }

  const request = (id: string) => ({ id, exchange: [{ speaker: "user" as const, text: id }] });

  it("claims the oldest request once and reports a turn", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const events: string[] = [];
    adapter.events.subscribe((event) => events.push(event.kind));
    await adapter.post(request("first"));
    await adapter.post(request("second"));
    expect(adapter.queuedCount).toBe(2);
    acknowledge(adapter, await adapter.listen("session-a", 10), "first");
    expect(adapter.queuedCount).toBe(1);
    expect(await adapter.listen("session-a", 10)).toEqual({ outcome: "already-listening" });
    await adapter.reply("first", () => "sent");
    acknowledge(adapter, await adapter.listen("session-a", 10), "second");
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
    acknowledge(adapter, await waiting, "first");
    expect(adapter.readyForRequest).toBe(false);
    await adapter.reply("first", () => "sent");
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
    acknowledge(adapter, await adapter.listen("session-a", 0), "after-disconnect");
    adapter.close();
  });

  it("bug: an empty zero-second poll can consume a later arrival", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const poll = adapter.listen("session-a", 0);
    expect(adapter.waiting).toBe(false);
    await adapter.post(request("later"));
    expect(await poll).toEqual({ outcome: "timeout" });
    acknowledge(adapter, await adapter.listen("session-a", 0), "later");
    adapter.close();
  });

  it("bug: an unacknowledged response blocks the FIFO after its client is gone", async () => {
    vi.useFakeTimers();
    const adapter = new ShellAgentAdapter("session-a");
    try {
      await adapter.post(request("first"));
      await adapter.post(request("second"));
      const claim = await adapter.listen("session-a", 0);
      if (claim.outcome !== "request") throw new Error("missing reservation");
      expect(await adapter.listen("session-a", 0, undefined, claim.claimId)).toEqual(claim);
      expect(await adapter.listen("session-a", 0)).toEqual({ outcome: "already-listening" });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(adapter.receive(claim.claimId, "first")).toBe(false);
      acknowledge(adapter, await adapter.listen("session-a", 0), "first");
    } finally {
      adapter.close();
      vi.useRealTimers();
    }
  });

  it("bug: a follow consumer can say its reply while the flushed line's receipt is in flight", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    await adapter.post(request("first"));
    const result = await adapter.listen("session-a", 0);
    if (result.outcome !== "request") throw new Error("missing reservation");
    const send = vi.fn(() => "sent" as const);
    const reply = adapter.reply("first", send);
    expect(send).not.toHaveBeenCalled();
    expect(adapter.receive(result.claimId, "first")).toBe(true);
    expect(await reply).toBe("sent");
    expect(await adapter.reply("first", send)).toBe("sent");
    expect(send).toHaveBeenCalledTimes(1);
    adapter.close();
  });

  it("does not deliver a duplicate or claim reentrantly during a take-up notification", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const waiting = adapter.listen("session-a", 100);
    adapter.events.subscribe((event) => {
      if (event.kind === "request.taken-up") void adapter.post(request("second"));
    });
    await adapter.post(request("first"));
    acknowledge(adapter, await waiting, "first");
    await adapter.post(request("first"));
    expect(adapter.queuedCount).toBe(1);
    await adapter.reply("first", () => "sent");
    acknowledge(adapter, await adapter.listen("session-a", 10), "second");
    adapter.close();
  });
});
