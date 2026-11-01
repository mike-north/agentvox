/** Request/response correlation and event fan-out for one bridge connection. */
import { describe, expect, it, vi } from "vitest";
import { BridgeLink } from "../src/bridge-link.js";
import type { RelayToBridgeMessage } from "../src/protocol.js";

function make(requestTimeoutMs = 50) {
  const sent: RelayToBridgeMessage[] = [];
  const link = new BridgeLink({ send: (m) => sent.push(m), requestTimeoutMs });
  return { link, sent };
}

describe("BridgeLink", () => {
  it("forwards a request and resolves with the matching response", async () => {
    const { link, sent } = make();
    const pending = link.forward("POST", "/api/session", { sdp: "offer" });
    const req = sent[0];
    expect(req?.type).toBe("request");
    if (req?.type !== "request") throw new Error("expected request");
    expect(req.method).toBe("POST");
    expect(req.path).toBe("/api/session");
    expect(req.body).toEqual({ sdp: "offer" });
    link.receive({ type: "response", id: req.id, status: 201, body: { sdp: "answer" } });
    await expect(pending).resolves.toEqual({ status: 201, body: { sdp: "answer" } });
  });

  it("ignores responses with unknown ids", () => {
    const { link } = make();
    expect(() => { link.receive({ type: "response", id: "nope", status: 200, body: null }); }).not.toThrow();
  });

  it("answers 504 when the bridge does not respond in time", async () => {
    vi.useFakeTimers();
    try {
      const { link } = make(1000);
      const pending = link.forward("GET", "/api/state", undefined);
      vi.advanceTimersByTime(1000);
      await expect(pending).resolves.toMatchObject({ status: 504 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails in-flight requests with 502 when closed, and refuses new ones", async () => {
    const { link } = make();
    const pending = link.forward("GET", "/api/state", undefined);
    link.close();
    await expect(pending).resolves.toMatchObject({ status: 502 });
    await expect(link.forward("GET", "/api/state", undefined)).resolves.toMatchObject({ status: 502 });
    expect(link.closed).toBe(true);
  });

  it("fans events out to every subscriber until they unsubscribe", () => {
    const { link } = make();
    const a: unknown[] = [];
    const b: unknown[] = [];
    const offA = link.subscribe((e) => a.push(e));
    link.subscribe((e) => b.push(e));
    link.receive({ type: "event", event: { kind: "status" } });
    offA();
    link.receive({ type: "event", event: { kind: "log" } });
    expect(a).toEqual([{ kind: "status" }]);
    expect(b).toEqual([{ kind: "status" }, { kind: "log" }]);
    expect(link.subscriberCount).toBe(1);
  });

  it("replays the latest retained event per key to late subscribers, in key order", () => {
    const { link } = make();
    link.receive({ type: "event", event: { kind: "status", n: 1 }, retain: "status" });
    link.receive({ type: "event", event: { kind: "whiteboard", n: 1 }, retain: "whiteboard" });
    link.receive({ type: "event", event: { kind: "log" } });
    link.receive({ type: "event", event: { kind: "status", n: 2 }, retain: "status" });
    const late: unknown[] = [];
    link.subscribe((e) => late.push(e));
    expect(late).toEqual([
      { kind: "whiteboard", n: 1 },
      { kind: "status", n: 2 },
    ]);
  });
});
