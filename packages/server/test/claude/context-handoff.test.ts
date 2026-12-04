/** Context delivery is acknowledged only by its own binding's stored-row receipt. */
import { describe, expect, it, vi } from "vitest";
import { ContextHandoff } from "../../src/claude/adapter.js";

describe("context handoff", () => {
  it("does not offer context to an absent or incompatible plugin", async () => {
    const handoff = new ContextHandoff();
    expect(await handoff.offer("s1", "r1", "row")).toBe(false);
    handoff.claim("s1", false);
    expect(await handoff.offer("s1", "r2", "row")).toBe(false);
  });

  it("waits for the matching stored receipt and refuses a different session or row", async () => {
    const handoff = new ContextHandoff();
    handoff.claim("s1", true);
    const result = handoff.offer("s1", "r1", "row");
    expect(handoff.claim("s1", true)).toEqual({ id: "r1", text: "row" });
    expect(handoff.ack("s2", "r1", true)).toBe(false);
    expect(handoff.ack("s1", "other", true)).toBe(false);
    expect(handoff.ack("s1", "r1", true)).toBe(true);
    expect(await result).toBe(true);
  });

  it("treats refusal and missing acknowledgement as failed delivery", async () => {
    vi.useFakeTimers();
    try {
      const handoff = new ContextHandoff({ timeoutMs: 100 });
      handoff.claim("s1", true);
      const refused = handoff.offer("s1", "r1", "row");
      handoff.claim("s1", true);
      handoff.ack("s1", "r1", false);
      expect(await refused).toBe(false);
      const lost = handoff.offer("s1", "r2", "row");
      handoff.claim("s1", true);
      await vi.advanceTimersByTimeAsync(100);
      expect(await lost).toBe(false);
      expect(handoff.ack("s1", "r2", true)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("invalidates pending and in-flight rows on close, including a late receipt", async () => {
    const handoff = new ContextHandoff();
    handoff.claim("s1", true);
    const offered = handoff.offer("s1", "r1", "row");
    handoff.claim("s1", true);
    handoff.close();
    expect(await offered).toBe(false);
    expect(handoff.ack("s1", "r1", true)).toBe(false);
    expect(handoff.claim("s1", true)).toBeNull();
  });
});

describe("context handoff receipt timer", () => {
  // On main the receipt wait is a plain setTimeout: referenced, and cleared when its row settles.
  it("is a referenced timer, cleared when the handoff closes", async () => {
    const schedule = vi.spyOn(globalThis, "setTimeout");
    const clear = vi.spyOn(globalThis, "clearTimeout");
    try {
      const handoff = new ContextHandoff({ timeoutMs: 60_000 });
      handoff.claim("s1", true);
      const offered = handoff.offer("s1", "r1", "row");
      const handle = schedule.mock.results.at(-1)?.value as NodeJS.Timeout | undefined;
      expect(handle?.hasRef()).toBe(true);
      handoff.close();
      expect(clear).toHaveBeenCalledWith(handle);
      expect(await offered).toBe(false);
    } finally {
      schedule.mockRestore();
      clear.mockRestore();
    }
  });
});
