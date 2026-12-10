/**
 * Exercises shell request ownership and FIFO delivery at the agent adapter seam. The intended
 * behavior is specified in the shell session design, independent of HTTP or CLI transport.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { describe, expect, it, vi } from "vitest";
import { ShellAgentAdapter } from "../../src/shell/adapter.js";

describe("ShellAgentAdapter", () => {
  function validate(adapter: ShellAgentAdapter, result: Awaited<ReturnType<ShellAgentAdapter["listen"]>>, id: string): void {
    expect(result).toMatchObject({ outcome: "request", request: request(id) });
    if (result.outcome !== "request") throw new Error("missing reservation");
    expect(adapter.validateDelivery(result.deliveryId)).toBe(true);
    expect(adapter.beginOutput(result.deliveryId)).toBe(true);
    adapter.confirmOutput(result.deliveryId);
  }

  const request = (id: string) => ({ id, exchange: [{ speaker: "user" as const, text: id }] });

  it("claims the oldest request once and reports a turn", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const events: string[] = [];
    adapter.events.subscribe((event) => events.push(event.kind));
    await adapter.post(request("first"));
    await adapter.post(request("second"));
    expect(adapter.queuedCount).toBe(2);
    validate(adapter, await adapter.listen("session-a", 10), "first");
    expect(adapter.queuedCount).toBe(1);
    expect(await adapter.listen("session-a", 10)).toEqual({ outcome: "already-listening" });
    adapter.reply("first", () => "sent");
    validate(adapter, await adapter.listen("session-a", 10), "second");
    expect(events).toContain("request.taken-up");
    adapter.close();
  });

  it("settles a held reply's request so the queue moves on, and answers retries with its fate after the session ends", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    await adapter.post(request("first"));
    await adapter.post(request("second"));
    expect(adapter.settle("first", "held-for-call")).toBe(false);
    validate(adapter, await adapter.listen("session-a", 10), "first");
    expect(adapter.reply("first", () => "reply-unavailable")).toBe("reply-unavailable");
    expect(adapter.settle("first", "held-for-call")).toBe(true);
    validate(adapter, await adapter.listen("session-a", 10), "second");
    expect(adapter.reply("first", () => "sent")).toBe("held-for-call");
    adapter.heldReplySpoken("first");
    adapter.close();
    expect(adapter.completion("first")).toBe("sent");
    expect(adapter.completion("second")).toBeUndefined();
  });

  it("invokes a callback registered twice only once", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const listener = vi.fn();
    adapter.events.subscribe(listener);
    adapter.events.subscribe(listener);

    await adapter.listen("session-a", 0);
    expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "agent.changed" }));
    adapter.close();
  });

  it("removes a callback registered twice with a single unsubscribe", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const listener = vi.fn();
    const unsubscribe = adapter.events.subscribe(listener);
    adapter.events.subscribe(listener);
    unsubscribe();

    await adapter.listen("session-a", 0);
    expect(listener).not.toHaveBeenCalled();
    adapter.close();
  });

  it("skips a later subscriber removed during dispatch", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const later = vi.fn();
    const first = vi.fn(() => { unsubscribe(); });
    adapter.events.subscribe(first);
    const unsubscribe = adapter.events.subscribe(later);

    await adapter.listen("session-a", 0);
    expect(first).toHaveBeenCalledTimes(1);
    expect(later).not.toHaveBeenCalled();
    adapter.close();
  });

  it("waits without consuming a request on timeout or a wrong session", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    expect(adapter.deliveryPolicy.canReceiveNow()).toBe(false);
    expect(await adapter.listen("session-b", 10)).toEqual({ outcome: "wrong-session" });
    const waiting = adapter.listen("session-a", 100);
    expect(adapter.waiting).toBe(true);
    expect(adapter.deliveryPolicy.canReceiveNow()).toBe(true);
    await adapter.post(request("first"));
    validate(adapter, await waiting, "first");
    expect(adapter.deliveryPolicy.canReceiveNow()).toBe(false);
    adapter.reply("first", () => "sent");
    expect(await adapter.listen("session-a", 1)).toEqual({ outcome: "timeout" });
    expect(adapter.waiting).toBe(false);
    expect(adapter.deliveryPolicy.canReceiveNow()).toBe(false);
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
    validate(adapter, await adapter.listen("session-a", 0), "after-disconnect");
    adapter.close();
  });

  it("bug: an empty zero-second poll can consume a later arrival", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const poll = adapter.listen("session-a", 0);
    expect(adapter.waiting).toBe(false);
    await adapter.post(request("later"));
    expect(await poll).toEqual({ outcome: "timeout" });
    validate(adapter, await adapter.listen("session-a", 0), "later");
    adapter.close();
  });

  it("bug: a recovering listen inherited the first attempt's ownership token", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    await adapter.post(request("first"));
    const first = await adapter.listen("session-a", 0, undefined, "retry-key");
    const second = await adapter.listen("session-a", 0, undefined, "retry-key");
    if (first.outcome !== "request" || second.outcome !== "request") throw new Error("missing delivery");
    expect(second.request).toEqual(first.request);
    expect(second.deliveryId).not.toBe(first.deliveryId);
    expect(adapter.validateDelivery(first.deliveryId)).toBe(false);
    expect(adapter.validateDelivery(second.deliveryId)).toBe(true);
    expect(await adapter.listen("session-a", 0)).toEqual({ outcome: "already-listening" });
    adapter.close();
  });

  it("bug: a same-claim retry acquires a lease already granted permission to publish", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const claim = "retry-key";
    await adapter.post(request("first"));
    const first = await adapter.listen("session-a", 0, undefined, claim);
    if (first.outcome !== "request") throw new Error("missing delivery");
    expect(adapter.validateDelivery(first.deliveryId)).toBe(true);
    expect(adapter.deliveryStatus("first")).toBe("uncertain");
    expect(adapter.beginOutput(first.deliveryId)).toBe(true);
    expect(await adapter.listen("session-a", 0, undefined, claim)).toEqual({ outcome: "already-listening" });
    adapter.confirmOutput(first.deliveryId);
    expect(adapter.deliveryStatus("first")).toBe("handed-off");
    adapter.close();
  });

  it("bug: lease expiry after validation lost the oldest request", async () => {
    vi.useFakeTimers();
    const adapter = new ShellAgentAdapter("session-a");
    try {
      await adapter.post(request("first"));
      await adapter.post(request("second"));
      const first = await adapter.listen("session-a", 0);
      validate(adapter, first, "first");
      if (first.outcome !== "request") throw new Error("missing delivery");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(adapter.validateDelivery(first.deliveryId)).toBe(false);
      validate(adapter, await adapter.listen("session-a", 0), "first");
      const send = vi.fn(() => "sent" as const);
      expect(adapter.reply("first", send)).toBe("sent");
      validate(adapter, await adapter.listen("session-a", 0), "second");
      expect(adapter.reply("first", send)).toBe("sent");
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      adapter.close();
      vi.useRealTimers();
    }
  });

  it("does not deliver a duplicate or claim reentrantly during a take-up notification", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const waiting = adapter.listen("session-a", 100);
    adapter.events.subscribe((event) => {
      if (event.kind === "request.taken-up") void adapter.post(request("second"));
    });
    await adapter.post(request("first"));
    validate(adapter, await waiting, "first");
    await adapter.post(request("first"));
    expect(adapter.queuedCount).toBe(1);
    adapter.reply("first", () => "sent");
    validate(adapter, await adapter.listen("session-a", 10), "second");
    adapter.close();
  });
  it("ignores a notice receipt that arrives after expiry before any retry clears the lease", async () => {
    vi.useFakeTimers();
    const adapter = new ShellAgentAdapter("session-a");
    const listenForNotice = () => adapter.listen("session-a", 0, undefined, undefined, true);
    try {
      await adapter.post(request("completed"));
      validate(adapter, await adapter.listen("session-a", 0), "completed");
      expect(adapter.reply("completed", () => "sent")).toBe("sent");
      adapter.replyNotHeard("completed");
      await adapter.post(request("next"));

      const first = await listenForNotice();
      if (first.outcome !== "reply-not-heard") throw new Error("missing notice");
      expect(adapter.validateDelivery(first.deliveryId)).toBe(true);
      expect(adapter.beginOutput(first.deliveryId)).toBe(true);
      expect(await adapter.listen("session-a", 0)).toEqual({ outcome: "already-listening" });
      await vi.advanceTimersByTimeAsync(10_000);

      // This receipt is the first operation to observe expiry.
      adapter.confirmOutput(first.deliveryId);
      const replay = await listenForNotice();
      if (replay.outcome !== "reply-not-heard") throw new Error("missing replay");
      expect(replay.requestId).toBe("completed");
      expect(replay.deliveryId).not.toBe(first.deliveryId);
      adapter.confirmOutput(first.deliveryId);
      expect(adapter.validateDelivery(replay.deliveryId)).toBe(true);
      expect(adapter.beginOutput(replay.deliveryId)).toBe(true);
      adapter.confirmOutput(replay.deliveryId);
      validate(adapter, await adapter.listen("session-a", 0), "next");
    } finally {
      adapter.close();
      vi.useRealTimers();
    }
  });

  it.each(["uncertain", "handed-off"] as const)("can publish a fresh lease for an already %s request without validating again", async (state) => {
    const adapter = new ShellAgentAdapter("session-a");
    const claim = "same-listener";
    const connection = new AbortController();
    try {
      await adapter.post(request("first"));
      const first = await adapter.listen("session-a", 0, connection.signal, claim);
      if (first.outcome !== "request") throw new Error("missing first offer");
      expect(adapter.beginOutput(first.deliveryId)).toBe(false);
      expect(adapter.validateDelivery(first.deliveryId)).toBe(true);
      if (state === "handed-off") {
        expect(adapter.beginOutput(first.deliveryId)).toBe(true);
        adapter.confirmOutput(first.deliveryId);
      }
      connection.abort();
      expect(adapter.deliveryStatus("first")).toBe(state);
      const retry = await adapter.listen("session-a", 0);
      if (retry.outcome !== "request") throw new Error("missing retry offer");
      expect(adapter.beginOutput(retry.deliveryId)).toBe(true);
      adapter.confirmOutput(retry.deliveryId);
      expect(adapter.deliveryStatus("first")).toBe("handed-off");
    } finally {
      adapter.close();
    }
  });

  it.each(["uncertain", "handed-off"] as const)("settles %s receipt, queued work and unfinished capture for their issuing calls", async (kind) => {
    const adapter = new ShellAgentAdapter("session-a");
    const oldCall = Symbol("old call");
    const currentCall = Symbol("current call");
    const issued = adapter.capture("first", oldCall);
    await adapter.post(request("first"), issued.consume());
    const waiting = adapter.capture("next", currentCall);
    await adapter.post(request("next"), waiting.consume());
    const capturing = adapter.capture("unfinished", currentCall);
    const listen = await adapter.listen("session-a", 0);
    if (listen.outcome !== "request") throw new Error("missing reservation");
    expect(adapter.validateDelivery(listen.deliveryId)).toBe(true);
    if (kind === "handed-off") {
      expect(adapter.beginOutput(listen.deliveryId)).toBe(true);
      adapter.confirmOutput(listen.deliveryId);
    }
    const settlement = adapter.deliveryPolicy.settle("session-ended");
    expect(settlement.reason).toBe("shell-session-ended");
    expect([...settlement.captures]).toMatchObject([
      { id: "unfinished", call: currentCall, notice: { kind: "dropped", text: "A spoken request that was still being captured was dropped." } },
    ]);
    expect(settlement.delivery("first", "first")).toMatchObject({
      call: oldCall, notice: { kind, text: kind === "uncertain"
        ? "The request about “first” may have reached the shell agent, but receipt was unconfirmed and no further reply will be spoken."
        : "The request about “first” was handed to the host transport, but no further reply will be spoken." },
    });
    expect(settlement.delivery("next", "next")).toMatchObject({
      call: currentCall, notice: { kind: "dropped", text: "The request about “next” was dropped from the queue." },
    });
    expect(capturing.consume()).toBeUndefined();
    adapter.close();
  });

  it("describes waiting, offering, handoff and completion without promising take-up", async () => {
    const adapter = new ShellAgentAdapter("session-a");
    const { phrases } = adapter;
    const facts = { id: "first", received: false, first: true, behind: false, readyAtPost: false };
    expect(phrases.name).toBe("the shell agent");
    expect(phrases.handover(facts)).toEqual({ queued: true, text: "The request is queued until the shell agent listens. Tell the user it is still waiting." });
    expect(phrases.handover({ ...facts, first: false }).text).toBe("The request is queued behind an earlier request awaiting its shell reply.");
    expect(phrases.handover({ ...facts, readyAtPost: true }).text).toBe("A shell listener was waiting. Receipt is unconfirmed.");
    await adapter.post(request("first"));
    const listen = await adapter.listen("session-a", 0);
    if (listen.outcome !== "request") throw new Error("missing reservation");
    expect(adapter.validateDelivery(listen.deliveryId)).toBe(true);
    expect(phrases.handover(facts).text).toBe("The request is being offered to the shell agent. Receipt is unconfirmed.");
    expect(phrases.handover({ ...facts, received: true })).toEqual({ queued: false, text: "The request was handed to the host transport. A reply is pending." });
    expect(phrases.started).toBe("Background only, nothing to say now. The request was handed to the host transport. A reply is pending. Mention this only if asked.");
    expect(phrases.finished(false, "Sam", null)).toBe("The shell agent replied and its turn ended. No further result is pending for this request.");
    adapter.close();
  });

});
