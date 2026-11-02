/**
 * Tests for the browser's runtime parsing of data-channel events and server UI events.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations (event shapes)
 * @see https://developers.openai.com/api/docs/guides/voice-webrtc?api=live
 */
import { describe, expect, it } from "vitest";
import { parseUiEvent } from "../../src/web/ui-events.js";
import { parseVoiceChannelEvent } from "../../src/web/voice-events.js";

describe("parseVoiceChannelEvent", () => {
  it("parses an input transcript delta with its timeline interval", () => {
    const raw = JSON.stringify({
      type: "session.input_transcript.delta",
      event_id: "event_transcript_1",
      delta: "What is",
      start_ms: 1000,
      end_ms: 1200,
    });

    expect(parseVoiceChannelEvent(raw)).toEqual({
      type: "session.input_transcript.delta",
      delta: "What is",
      start_ms: 1000,
      end_ms: 1200,
    });
  });

  it("parses session.started with and without a session object", () => {
    expect(parseVoiceChannelEvent('{"type":"session.started","session":{"id":"live_1"}}')).toEqual({
      type: "session.started",
      session: { id: "live_1" },
    });
    expect(parseVoiceChannelEvent('{"type":"session.started"}')).toEqual({ type: "session.started" });
  });

  it.each(["session.closed", "session.input_audio.muted", "session.input_audio.unmuted"])("parses %s", (type) => {
    expect(parseVoiceChannelEvent(JSON.stringify({ type, event_id: "x" }))).toEqual({ type });
  });

  it("parses an error event", () => {
    const raw = '{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}';

    expect(parseVoiceChannelEvent(raw)).toEqual({ type: "error", error: { message: "bad" } });
  });

  it.each([
    ["unknown event type", '{"type":"response.event","x":1}'],
    ["malformed JSON", "{nope"],
    ["transcript delta missing timing", '{"type":"session.input_transcript.delta","delta":"hi"}'],
    ["non-object JSON", "42"],
    ["binary (non-string) message", new ArrayBuffer(4)],
  ])("ignores %s", (_name, raw) => {
    expect(parseVoiceChannelEvent(raw)).toBeNull();
  });
});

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
