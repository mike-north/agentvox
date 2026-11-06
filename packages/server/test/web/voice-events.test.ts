/**
 * Tests for the browser's runtime parsing of GPT-Live data-channel events.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations (event shapes)
 * @see https://developers.openai.com/api/docs/guides/voice-webrtc?api=live
 */
import { describe, expect, it } from "vitest";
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

  it("retains a closure reason for a phone to explain its dropped call", () => {
    expect(parseVoiceChannelEvent('{"type":"session.closed","reason":"connection_lost"}')).toEqual({ type: "session.closed", reason: "connection_lost" });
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
