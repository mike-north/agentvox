/**
 * Standby probes require server acceptance of their own append within the measured window.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALL_START_TAG, SAY_RESULT_TEXT } from "@agtvox/contracts";
import type { LoggedEvent } from "../../src/observability/events.js";
import { socketFetch } from "../../src/socket-http.js";
import { TEST_REPLY_TOKEN } from "../http/helpers.js";
import type { ScenarioContext } from "../../e2e/harness/scenario.js";
import * as standbyProbe from "../../e2e/harness/standby-probe.js";
import { exec } from "../../e2e/harness/system.js";
import { StandbySideband } from "../../e2e/harness/standby-sideband.js";
import idleScenario from "../../e2e/scenarios/standby-probe-idle.js";
import keepaliveScenario from "../../e2e/scenarios/standby-probe-keepalive.js";
import replyScenario from "../../e2e/scenarios/standby-probe-reply.js";

vi.mock("../../e2e/harness/system.js", () => ({ exec: vi.fn() }));
vi.mock("../../src/socket-http.js", () => ({ socketFetch: vi.fn() }));

vi.mock("../../e2e/harness/standby-probe.js", async (original) => ({
  ...await original<typeof standbyProbe>(),
  beginProbe: vi.fn(),
  startSilentCall: () => Promise.resolve(0),
  recordClip: () => Promise.resolve(Buffer.alloc(0)),
  until: (_ctx: ScenarioContext, at: number) => { vi.setSystemTime(at); return Promise.resolve(); },
}));

/** Bridge log entries use the observation clock and monotonically increasing sequence numbers. */
function bridgeEvent(seq: number, at: number, kind: LoggedEvent["kind"], fields: Partial<LoggedEvent> = {}): LoggedEvent {
  return { seq, ts: new Date(at).toISOString(), kind, src: "voice", level: "info", msg: kind, data: {}, ...fields } as LoggedEvent;
}

function context(probe: StandbySideband, events: LoggedEvent[], startMicrophoneClip: () => Promise<{ startedAt: number; seconds: number }>) {
  const check = vi.fn();
  const noVerdict = vi.fn();
  const ctx = {
    bridge: { standby: probe, events, port: 47999 },
    chrome: {
      startMicrophoneClip,
      outboundMicrophoneStats: vi.fn()
        .mockResolvedValueOnce({ trackId: "mic", packets: 150, energy: 0.1 })
        .mockResolvedValueOnce({ trackId: "mic", packets: 500, energy: 0.2 }),
    },
    session: { bridgeHome: "/scratch-bridge-home", sessionId: "scratch-session" },
    checkout: "/scratch-checkout",
    sessionCwd: "/scratch-session",
    signal: new AbortController().signal,
    capReached: () => false,
    check,
    noVerdict,
    note: () => undefined,
    hangUp: () => Promise.resolve(),
  } as unknown as ScenarioContext;
  return { ctx, check, noVerdict };
}


describe("standby append evidence", () => {
  it("does not pass a keepalive with zero correlated thinking acknowledgements", () => {
    const probe = new StandbySideband();
    probe.received.push({ at: 110, event: {
      type: "session.thinking.appended", event_id: "ack", start_ms: 110, end_ms: 110, client_event_id: "other",
    } });
    expect(probe.acceptedAppend("measured", "thinking", 100, 200)).toBe(false);
    expect(probe.acceptedAppend("other", "thinking", 100, 200)).toBe(true);
  });

  it("does not pass a standby reply after explicit append rejection", () => {
    const probe = new StandbySideband();
    probe.received.push({ at: 110, event: {
      type: "session.commentary.appended", event_id: "ack", start_ms: 110, end_ms: 110, client_event_id: "reply",
    } }, { at: 120, event: {
      type: "error", event_id: "error",
      error: { client_event_id: "reply", type: "invalid_request_error", code: "rejected", message: "test rejection" },
    } });
    expect(probe.acceptedAppend("reply", "commentary", 100, 200)).toBe(false);
  });
});

describe("standby probe verdicts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    { pause: false, resumeOffset: 100, passes: false },
    { pause: true, resumeOffset: -100, passes: false },
    { pause: true, resumeOffset: 100, passes: true },
    { pause: true, resumeOffset: null, passes: false },
  ])("requires an idle pause and a follow-up wake ($pause, $resumeOffset ms)", async ({ pause, resumeOffset, passes }) => {
    const probe = new StandbySideband();
    let clips = 0;
    const run = context(probe, [], () => {
      const startedAt = Date.now();
      if (clips++ === 0) {
        probe.received.push({ at: startedAt + 500, event: {
          type: "session.input_transcript.delta", event_id: "greeting", start_ms: 0, end_ms: 400, delta: "Checking the line.",
        } }, { at: startedAt + 800, event: {
          type: "session.output_transcript.delta", event_id: "answer", start_ms: 500, end_ms: 700, delta: "Hello.",
        } });
        if (pause) probe.received.push({ at: startedAt + 12_000, event: { type: "session.paused", event_id: "pause" } });
      } else if (resumeOffset !== null) {
        probe.received.push({ at: startedAt + resumeOffset, event: { type: "session.resumed", event_id: "resume" } },
          { at: startedAt + 500, event: {
            type: "session.input_transcript.delta", event_id: "followup", start_ms: 0, end_ms: 400, delta: "Are you still there?",
          } });
      }
      return Promise.resolve({ startedAt, seconds: 1 });
    });
    await idleScenario.run(run.ctx);
    expect(run.noVerdict).not.toHaveBeenCalled();
    expect(run.check).toHaveBeenCalledWith("measured standby after small talk without delegation", true, expect.any(String));
    expect(run.check).toHaveBeenCalledWith("paused during silence and resumed after follow-up speech", passes, expect.any(String));
  });

  it("requires a no-append control and refuses a full keepalive trial without correlated acceptance", async () => {
    const probe = new StandbySideband();
    const events = [bridgeEvent(1, 0, "voice.started")];
    let clips = 0;
    const send = vi.spyOn(probe, "sendThinking").mockReturnValue(true);
    const startMicrophoneClip = () => {
      const startedAt = Date.now();
      clips += 1;
      events.push(clips === 1 ? bridgeEvent(2, startedAt + 12_000, "voice.paused")
        : bridgeEvent(3, startedAt + 100, "voice.resumed"));
      probe.received.push({ at: startedAt + 100, event: {
        type: "session.input_transcript.delta", event_id: `in_${String(clips)}`, start_ms: startedAt, end_ms: startedAt + 100, delta: "Checking the line.",
      } }, { at: startedAt + 1000, event: {
        type: "session.output_transcript.delta", event_id: `out_${String(clips)}`, start_ms: startedAt + 100, end_ms: startedAt + 1000, delta: "Hello.",
      } });
      return Promise.resolve({ startedAt, seconds: 1 });
    };
    const run = context(probe, events, startMicrophoneClip);
    await keepaliveScenario.run(run.ctx);
    expect(clips).toBe(2);
    expect(send.mock.calls).toEqual(Array.from({ length: 6 }, (_, i) => [null, `standby_keepalive_${String(i + 1)}`]));
    expect(run.check).not.toHaveBeenCalled();
    expect(run.noVerdict).toHaveBeenCalledWith("the thinking cadence was accepted during silence", "confounded", expect.any(String));
  });

  it.each([
    { rejected: false, spoken: true },
    { rejected: false, spoken: false },
    { rejected: true, spoken: false },
  ])("requires post-wake transcript evidence for an authenticated terminal note ($rejected, $spoken)", async ({ rejected, spoken }) => {
    const probe = new StandbySideband();
    const handover = bridgeEvent(1, 0, "request.handed-over", { request: "d_1" });
    const turnEnded = bridgeEvent(2, 500, "request.turn-ended", { request: "d_1" });
    const pause = bridgeEvent(3, 10_000, "voice.paused");
    const events = [handover, turnEnded, pause];
    vi.setSystemTime(10_050);
    vi.mocked(socketFetch).mockReturnValue((url, init) => {
      expect(url).toBe("http://127.0.0.1/api/reply-token");
      expect(init?.body).toBe(JSON.stringify({ sessionId: "scratch-session" }));
      return Promise.resolve(Response.json({ token: TEST_REPLY_TOKEN, handoff: `${CALL_START_TAG} ${TEST_REPLY_TOKEN}` }));
    });
    vi.mocked(exec).mockImplementation((_file, args, opts) => {
      const text = "The terminal probe is a cobalt lighthouse.";
      expect(args).toEqual(["say", "--reply-token", TEST_REPLY_TOKEN, "--", text]);
      expect(opts?.env).toMatchObject({ VOX_PORT: "47999", HOME: "/scratch-bridge-home", CLAUDE_CODE_SESSION_ID: "" });
      events.push(bridgeEvent(4, Date.now(), "voice.command.sent", {
        data: { kind: "commentary", clientEventId: "vc_1" },
      }), bridgeEvent(5, Date.now(), "voice.append-while-paused"));
      probe.commentary.push({ at: Date.now(), event: {
        type: "session.commentary.append", event_id: "vc_1", content: text, delegation_id: null,
      } });
      probe.received.push(rejected ? { at: Date.now() + 100, event: {
        type: "error", event_id: "err", client_event_id: "vc_1",
        error: { type: "invalid_request_error", code: "rejected", message: "test rejection" },
      } } : { at: Date.now() + 100, event: {
        type: "session.commentary.appended", event_id: "ack", client_event_id: "vc_1", start_ms: 0, end_ms: 0,
      } });
      return Promise.resolve(SAY_RESULT_TEXT.sent);
    });
    vi.mocked(standbyProbe.beginProbe).mockResolvedValue({ probe, handover, request: "d_1", branch: "topic" });
    const play = vi.fn(() => {
      const startedAt = Date.now();
      expect(startedAt).toBeGreaterThanOrEqual(40_050);
      events.push(bridgeEvent(6, startedAt + 100, "voice.resumed"));
      probe.received.push({ at: startedAt + 100, event: {
        type: "session.input_transcript.delta", event_id: "followup", start_ms: startedAt, end_ms: startedAt + 500, delta: "Are you there?",
      } });
      probe.received.push({ at: startedAt + 700, event: {
        type: "session.output_transcript.delta", event_id: "answer", start_ms: 600, end_ms: 1400,
        delta: spoken ? "The terminal probe is a cobalt lighthouse." : "Yes, I'm here.",
      } });
      return Promise.resolve({ startedAt, seconds: 1 });
    });
    const run = context(probe, events, play);
    await replyScenario.run(run.ctx);
    expect(play).toHaveBeenCalledTimes(1);
    expect(run.noVerdict).not.toHaveBeenCalled();
    expect(run.check).toHaveBeenCalledWith("the provider did not reject the terminal append", !rejected, expect.any(String));
    expect(run.check).toHaveBeenCalledWith("the post-wake transcript contains the terminal note", spoken, expect.any(String));
  });
});
