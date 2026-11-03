/**
 * Tests for parsing the bridge's UI event stream (`/api/events`) into `UiEvent`s, as the
 * companion page does with each SSE `data:` payload.
 *
 * @see https://html.spec.whatwg.org/multipage/server-sent-events.html#parsing-an-event-stream
 */
import { describe, expect, it } from "vitest";
import { parseUiEvent } from "../src/index.js";

describe("parseUiEvent", () => {
  it("rejects the retired whiteboard event like any unknown kind", () => {
    expect(parseUiEvent('{"kind":"whiteboard","board":null}')).toBeNull();
  });

  it("parses a status event including a pending permission and a pending remote link", () => {
    const status = {
      boundSession: { label: "demo", cwd: null, sessionId: "s-1" },
      sessionReachable: true,
      voiceConnected: true,
      voiceMuted: false,
      activeDelegationId: "d_1",
      pendingPermission: { requestId: "r1", toolName: "Bash", description: "run tests" },
      hooksSeen: true,
      mailbox: {
        pending: { id: "mb_1", link: "https://bucket.example/p#m=k", expiresAt: "2024-01-15T10:45:00.000Z" },
        remoteLive: false,
      },
    };

    expect(parseUiEvent(JSON.stringify({ kind: "status", status }))).toEqual({ kind: "status", status });
  });

  it("rejects a status that does not say whether the session is reachable", () => {
    const status = {
      boundSession: { label: "demo", cwd: null, sessionId: "s-1" },
      voiceConnected: true,
      voiceMuted: false,
      activeDelegationId: null,
      pendingPermission: null,
      hooksSeen: true,
      mailbox: null,
    };
    expect(parseUiEvent(JSON.stringify({ kind: "status", status }))).toBeNull();
  });

  it("parses caption and log events", () => {
    expect(parseUiEvent('{"kind":"caption","role":"user","text":"hi","final":false}')).toEqual({
      kind: "caption",
      role: "user",
      text: "hi",
      final: false,
    });
    expect(parseUiEvent('{"kind":"log","level":"warn","message":"m"}')).toEqual({
      kind: "log",
      level: "warn",
      message: "m",
    });
  });

  it("parses the terminal hang-up event", () => {
    expect(parseUiEvent('{"kind":"call","state":"ended-by-terminal"}')).toEqual({ kind: "call", state: "ended-by-terminal" });
    expect(parseUiEvent('{"kind":"call","state":"other"}')).toBeNull();
  });

  it("parses the voice agent's hang-up event", () => {
    expect(parseUiEvent('{"kind":"call","state":"ended-by-agent"}')).toEqual({ kind: "call", state: "ended-by-agent" });
  });

  it("parses the moved-to-phone event", () => {
    expect(parseUiEvent('{"kind":"call","state":"moved-to-phone"}')).toEqual({ kind: "call", state: "moved-to-phone" });
  });

  it("parses a heartbeat event and rejects a non-positive interval", () => {
    expect(parseUiEvent('{"kind":"heartbeat","at":1700000000000,"everyMs":15000}')).toEqual({
      kind: "heartbeat",
      at: 1_700_000_000_000,
      everyMs: 15_000,
    });
    expect(parseUiEvent('{"kind":"heartbeat","at":1,"everyMs":0}')).toBeNull();
  });

  it.each([
    ["unknown kind", '{"kind":"nope"}'],
    ["bad caption role", '{"kind":"caption","role":"robot","text":"x","final":true}'],
    ["status missing fields", '{"kind":"status","status":{}}'],
    ["malformed JSON", "not json"],
  ])("rejects %s", (_name, raw) => {
    expect(parseUiEvent(raw)).toBeNull();
  });
});
