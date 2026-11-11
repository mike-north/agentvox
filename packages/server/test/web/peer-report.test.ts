/**
 * The page's side of `call.reportPeer`: every transition becomes one command, and no failure to
 * send it (no link, a rejected promise, a link that throws) reaches the call.
 */
import { describe, expect, it, vi } from "vitest";
import { peerTransitionReporter } from "../../src/web/peer-report.js";

const STATES = { connection: "disconnected", ice: "checking" } as const;

describe("peerTransitionReporter", () => {
  it("sends call.reportPeer with the transition's states", () => {
    const send = vi.fn(() => Promise.resolve({ ok: true }));
    peerTransitionReporter({ send } as never)(STATES);
    expect(send).toHaveBeenCalledExactlyOnceWith("call.reportPeer", STATES);
  });

  it("reports nothing on a page with no bridge link (the phone)", () => {
    expect(() => {
      peerTransitionReporter(null)(STATES);
    }).not.toThrow();
  });

  it("swallows a send that rejects", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const send = vi.fn(() => Promise.reject(new Error("link closed")));
      expect(() => {
        peerTransitionReporter({ send })(STATES);
      }).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("swallows a send that throws", () => {
    const send = vi.fn(() => {
      throw new Error("link gone");
    });
    expect(() => {
      peerTransitionReporter({ send })(STATES);
    }).not.toThrow();
    expect(send).toHaveBeenCalledOnce();
  });
});
