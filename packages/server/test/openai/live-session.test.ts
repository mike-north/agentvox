/**
 * Tests for LiveVoiceSession against a fake sideband. Event names and payload shapes come from the
 * Live API reference types (`openai/resources/live/live.d.ts`) and the delegation guide: appends
 * require `delegation_id` (null = session-wide) and carry `content` (<= 500 tokens).
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 * @see https://developers.openai.com/api/docs/guides/voice-server-controls?api=live
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import { APIError } from "openai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DelegationCreatedEvent,
  ErrorEvent,
  InputTranscriptDeltaEvent,
  LiveCreateParams,
  OutputTranscriptDeltaEvent,
  SessionClosedEvent,
  SessionStartedEvent,
} from "openai/resources/live/live";
import type {
  ConnectClientEvent,
  ConnectServerEvent,
} from "openai/resources/live/sideband/sideband";
import {
  BROWSER_VISIBLE_SERVER_EVENTS,
  CLOSE_TIMEOUT_MS,
  LiveVoiceSession,
  CLOSE_REASON_MAX_BYTES,
  STAGED_TRANSCRIPT_LIMIT,
  type StagedConversationDrop,
  boundCloseReason,
  buildSessionConfig,
  type LiveSessionError,
  type SidebandClose,
  type SidebandEvents,
  type SidebandLike,
} from "../../src/openai/live-session.js";

/** In-memory sideband: records what the session sends and lets tests push server events. */
class FakeSideband implements SidebandLike {
  readonly sent: ConnectClientEvent[] = [];
  closeCalls = 0;
  isOpen = true;
  failSend = false;
  reportSendFailure = false;
  readonly #listeners: {
    event: ((e: ConnectServerEvent) => void)[];
    error: ((e: Error) => void)[];
    close: ((close: SidebandClose) => void)[];
  } = { event: [], error: [], close: [] };

  on<K extends keyof SidebandEvents>(
    event: K,
    listener: (...args: SidebandEvents[K]) => void,
  ): void {
    // Each branch re-narrows K, which TypeScript cannot do across a generic index.
    const l: unknown = listener;
    if (event === "event") this.#listeners.event.push(l as (e: ConnectServerEvent) => void);
    else if (event === "error") this.#listeners.error.push(l as (e: Error) => void);
    else this.#listeners.close.push(l as (close: SidebandClose) => void);
  }

  send(event: ConnectClientEvent): void {
    if (this.failSend) throw new Error("test send failure");
    if (this.reportSendFailure) {
      this.fail(new Error("test SDK send failure"));
      return;
    }
    this.sent.push(event);
  }

  close(): void {
    this.closeCalls += 1;
  }

  /**
   * Delivers a decoded JSON value as the SDK's "event" channel does. The SDK asserts its static
   * event union after checking only the top-level `type`, so malformed known events belong here.
   */
  receive(event: unknown): void {
    for (const l of this.#listeners.event) l(event as ConnectServerEvent);
  }

  fail(error: Error): void {
    for (const l of this.#listeners.error) l(error);
  }

  drop(close: SidebandClose = { code: 1006, reason: "", unsent: 0 }): void {
    for (const l of this.#listeners.close) l(close);
  }
}

const SESSION_RESOURCE = {} as SessionClosedEvent["session"];
const USAGE = {} as SessionClosedEvent["usage"];

function setup(closeTimeoutMs?: number): { session: LiveVoiceSession; sideband: FakeSideband } {
  const sideband = new FakeSideband();
  const session = new LiveVoiceSession({
    sessionId: "live_sess_1",
    sdpAnswer: "v=0 answer",
    sideband,
    ...(closeTimeoutMs === undefined ? {} : { closeTimeoutMs }),
  });
  return { session, sideband };
}

const closedEvent: SessionClosedEvent = {
  type: "session.closed",
  event_id: "evt_closed",
  reason: "close_requested",
  session: SESSION_RESOURCE,
  usage: USAGE,
};

describe("event fan-out", () => {
  it("ignores a standby transition with malformed wire correlation fields", () => {
    const { session, sideband } = setup();
    const paused = vi.fn();
    session.on("paused", paused);
    // The SDK can decode JSON that does not match its declaration.
    sideband.receive({ type: "session.paused", event_id: 123 });
    expect(paused).not.toHaveBeenCalled();
  });

  it("say-no-call: only a currently open sideband accepts a reply; closing, closed and send failures refuse it", async () => {
    const { session, sideband } = setup(1);
    const command = { kind: "commentary", delegationId: null, content: "Test reply." } as const;
    sideband.isOpen = false;
    expect(session.trySend(command)).toBe(false);
    expect(sideband.sent).toEqual([]);
    sideband.isOpen = true;
    expect(session.tryAppend(command)).toBe("vc_1");
    sideband.failSend = true;
    expect(session.trySend(command)).toBe(false);
    sideband.failSend = false;
    sideband.reportSendFailure = true;
    expect(session.trySend(command)).toBe(false);
    sideband.reportSendFailure = false;
    const closing = session.close();
    expect(session.trySend(command)).toBe(false);
    sideband.receive(closedEvent);
    await closing;
    expect(session.trySend(command)).toBe(false);
    expect(sideband.sent.filter((e) => e.type === "session.commentary.append")).toHaveLength(1);
  });

  it("routes each server event type to its matching session event", () => {
    const { session, sideband } = setup();
    const started: SessionStartedEvent[] = [];
    const delegations: DelegationCreatedEvent[] = [];
    const inputs: InputTranscriptDeltaEvent[] = [];
    const outputs: OutputTranscriptDeltaEvent[] = [];
    const closed: SessionClosedEvent[] = [];
    session.on("started", (e) => started.push(e));
    session.on("delegation", (e) => delegations.push(e));
    session.on("inputTranscript", (e) => inputs.push(e));
    session.on("outputTranscript", (e) => outputs.push(e));
    session.on("closed", (e) => closed.push(e));

    const startedEvt: SessionStartedEvent = {
      type: "session.started",
      event_id: "e1",
      session: SESSION_RESOURCE,
    };
    const delegationEvt: DelegationCreatedEvent = {
      type: "session.delegation.created",
      event_id: "e2",
      offset_ms: 4200,
      delegation: { id: "deleg_1", target: "client", type: "delegation" },
    };
    const inputEvt: InputTranscriptDeltaEvent = {
      type: "session.input_transcript.delta",
      event_id: "e3",
      delta: "hello",
      start_ms: 100,
      end_ms: 400,
    };
    const outputEvt: OutputTranscriptDeltaEvent = {
      type: "session.output_transcript.delta",
      event_id: "e4",
      delta: "hi",
      start_ms: 500,
      end_ms: 700,
    };
    for (const e of [startedEvt, delegationEvt, inputEvt, outputEvt, closedEvent])
      sideband.receive(e);

    expect(started).toEqual([startedEvt]);
    expect(delegations).toEqual([delegationEvt]);
    expect(inputs).toEqual([inputEvt]);
    expect(outputs).toEqual([outputEvt]);
    expect(closed).toEqual([closedEvent]);
  });

  it("regression: a malformed delegation event reports a bounded error and leaves the next delegation usable", () => {
    const { session, sideband } = setup();
    const errors: LiveSessionError[] = [];
    const delegations: DelegationCreatedEvent[] = [];
    session.on("error", (error) => errors.push(error));
    session.on("delegation", (event) => delegations.push(event));
    const validDelegation: DelegationCreatedEvent = {
      type: "session.delegation.created",
      event_id: "event_valid_delegation",
      offset_ms: 4200,
      delegation: { id: "deleg_valid", target: "client", type: "delegation" },
    };

    sideband.receive({
      type: "session.delegation.created",
      event_id: "event_without_delegation",
      offset_ms: 4100,
    });
    sideband.receive(validDelegation);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      source: "transport",
      error: { message: "Invalid session.delegation.created event from the Live sideband" },
    });
    expect(delegations).toEqual([validDelegation]);
  });

  it.each([
    ["session.input_transcript.delta", "inputTranscript"],
    ["session.output_transcript.delta", "outputTranscript"],
  ] as const)("drops malformed %s payloads and forwards the next transcript", (type, channel) => {
    const { session, sideband } = setup();
    const errors: LiveSessionError[] = [];
    const transcripts: unknown[] = [];
    session.on("error", (error) => errors.push(error));
    session.on(channel, (event) => transcripts.push(event));

    const valid = { type, event_id: "valid", delta: "hello", start_ms: 100, end_ms: 400 };
    sideband.receive({ ...valid, delta: null });
    sideband.receive({ ...valid, start_ms: "100" });
    sideband.receive(valid);

    expect(transcripts).toEqual([valid]);
    expect(errors).toHaveLength(2);
    for (const error of errors) {
      expect(error).toMatchObject({
        source: "transport",
        error: { message: `Invalid ${type} event from the Live sideband` },
      });
    }
  });

  it("reports a malformed API error as a bounded diagnostic", () => {
    const { session, sideband } = setup();
    const errors: LiveSessionError[] = [];
    session.on("error", (error) => errors.push(error));

    sideband.receive({ type: "error", event_id: "missing_error_details" });

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      source: "transport",
      error: { message: "Invalid error event from the Live sideband" },
    });
  });

  it("surfaces API error events as server errors with their client_event_id", () => {
    const { session, sideband } = setup();
    const errors: LiveSessionError[] = [];
    session.on("error", (e) => errors.push(e));
    const errorEvt: ErrorEvent = {
      type: "error",
      event_id: "e9",
      client_event_id: "vc_1",
      error: { type: "invalid_request_error", code: "unknown_parameter", message: "bad" },
    };
    sideband.receive(errorEvt);
    expect(errors).toEqual([{ source: "server", event: errorEvt }]);
  });

  it("reports an error answering a command with the event id that command was sent under", () => {
    const { session, sideband } = setup();
    const errors: LiveSessionError[] = [];
    session.on("error", (e) => errors.push(e));
    const sentAs = session.send({ kind: "commentary", delegationId: "deleg_1", content: "hi" });
    sideband.receive({
      type: "error",
      event_id: "e10",
      client_event_id: sentAs,
      error: { type: "invalid_request_error", code: "delegation_not_found", message: "no such delegation" },
    });
    expect(sentAs).toBe("vc_1");
    expect(errors).toEqual([expect.objectContaining({ source: "server", event: expect.objectContaining({ client_event_id: "vc_1" }) as unknown })]);
  });

  it("reports session.closed with the reason the API gave", () => {
    const { session, sideband } = setup();
    const reasons: string[] = [];
    session.on("closed", (e) => reasons.push(e.reason));
    sideband.receive({ ...closedEvent, reason: "expired" });
    expect(reasons).toEqual(["expired"]);
  });

  it("surfaces transport failures as transport errors", () => {
    const { session, sideband } = setup();
    const errors: LiveSessionError[] = [];
    session.on("error", (e) => errors.push(e));
    const boom = new Error("socket reset");
    sideband.fail(boom);
    expect(errors).toEqual([{ source: "transport", error: boom }]);
  });

  it("does not throw when an error arrives with no error listener", () => {
    const { sideband } = setup();
    expect(() => {
      sideband.fail(new Error("unobserved"));
    }).not.toThrow();
  });

  it("emits disconnected when the sideband closes", () => {
    const { session, sideband } = setup();
    const onDisconnected = vi.fn();
    session.on("disconnected", onDisconnected);
    sideband.drop();
    expect(onDisconnected).toHaveBeenCalledOnce();
  });

  // Bug: a sideband close reached `disconnected` with no arguments, so a dropped call's log could
  // not say whether the socket was lost (1006) or closed on purpose with a reason.
  it("regression: disconnected carries the close code, reason and unsent count the sideband gave", () => {
    const { session, sideband } = setup();
    const onDisconnected = vi.fn();
    session.on("disconnected", onDisconnected);
    sideband.drop({ code: 4001, reason: "idle timeout", unsent: 2 });
    expect(onDisconnected).toHaveBeenCalledExactlyOnceWith({ code: 4001, reason: "idle timeout", unsent: 2 });
  });

  it("ignores server events it does not model", () => {
    const { session, sideband } = setup();
    const onAny = vi.fn();
    for (const name of [
      "started",
      "delegation",
      "inputTranscript",
      "outputTranscript",
      "error",
      "closed",
    ] as const) {
      session.on(name, onAny);
    }
    sideband.receive({ type: "session.thinking.appended", event_id: "e1", start_ms: 0, end_ms: 0 });
    expect(onAny).not.toHaveBeenCalled();
  });

  it("stops delivering to a removed listener", () => {
    const { session, sideband } = setup();
    const listener = vi.fn();
    session.on("disconnected", listener);
    session.off("disconnected", listener);
    sideband.drop();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("staged conversation", () => {
  const outputDelta = (n: number): OutputTranscriptDeltaEvent => ({
    type: "session.output_transcript.delta",
    event_id: `out_${String(n)}`,
    delta: "x",
    start_ms: n,
    end_ms: n + 1,
  });
  const delegation: DelegationCreatedEvent = {
    type: "session.delegation.created",
    event_id: "deleg_evt",
    offset_ms: 9000,
    delegation: { id: "deleg_late", target: "client", type: "delegation" },
  };

  it("a delegation staged after the transcript bound is full is still delivered on promotion (staging buffer dropped delegations)", () => {
    const { session, sideband } = setup();
    session.stageConversation();
    for (let n = 0; n < STAGED_TRANSCRIPT_LIMIT; n += 1) sideband.receive(outputDelta(n));
    sideband.receive(delegation);
    const delegations: DelegationCreatedEvent[] = [];
    const outputs: OutputTranscriptDeltaEvent[] = [];
    session.on("delegation", (e) => delegations.push(e));
    session.on("outputTranscript", (e) => outputs.push(e));
    session.promoteConversation();
    expect(delegations).toEqual([delegation]);
    expect(outputs).toHaveLength(STAGED_TRANSCRIPT_LIMIT);
  });

  it("reports transcript deltas dropped past the bound once, at promotion, and keeps arrival order", () => {
    const { session, sideband } = setup();
    const drops: StagedConversationDrop[] = [];
    session.on("stagedConversationDropped", (d) => drops.push(d));
    session.stageConversation();
    sideband.receive(delegation);
    for (let n = 0; n < STAGED_TRANSCRIPT_LIMIT + 3; n += 1) sideband.receive(outputDelta(n));
    expect(drops).toEqual([]);
    const order: string[] = [];
    session.on("delegation", (e) => order.push(e.event_id));
    session.on("outputTranscript", (e) => order.push(e.event_id));
    session.promoteConversation();
    expect(drops).toEqual([{ transcriptDeltas: 3, delegations: 0 }]);
    expect(order[0]).toBe("deleg_evt");
    expect(order.at(-1)).toBe(`out_${String(STAGED_TRANSCRIPT_LIMIT - 1)}`);
  });

  it("reports nothing when nothing was dropped", () => {
    const { session, sideband } = setup();
    const drops: StagedConversationDrop[] = [];
    session.on("stagedConversationDropped", (d) => drops.push(d));
    session.stageConversation();
    sideband.receive(outputDelta(1));
    session.promoteConversation();
    expect(drops).toEqual([]);
  });

  it("reports every staged event as dropped when the session ends before promotion", () => {
    const { session, sideband } = setup();
    const drops: StagedConversationDrop[] = [];
    const delegations: DelegationCreatedEvent[] = [];
    session.on("stagedConversationDropped", (d) => drops.push(d));
    session.on("delegation", (e) => delegations.push(e));
    session.stageConversation();
    sideband.receive(outputDelta(1));
    sideband.receive(delegation);
    sideband.receive(closedEvent);
    session.promoteConversation();
    expect(drops).toEqual([{ transcriptDeltas: 1, delegations: 1 }]);
    expect(delegations).toEqual([]);
  });
});

describe("send", () => {
  it.each([
    ["thinking", "session.thinking.append"],
    ["commentary", "session.commentary.append"],
    ["instructions", "session.instructions.append"],
  ] as const)("maps %s to %s with delegation_id and content", (kind, type) => {
    const { session, sideband } = setup();
    session.send({ kind, content: "Claude edited src/foo.ts", delegationId: "deleg_7" });
    expect(sideband.sent).toEqual([
      { type, delegation_id: "deleg_7", content: "Claude edited src/foo.ts", event_id: "vc_1" },
    ]);
  });

  it("sends a null delegation_id for session-wide context", () => {
    const { session, sideband } = setup();
    session.send({ kind: "thinking", content: "ctx", delegationId: null });
    expect(sideband.sent[0]).toMatchObject({ delegation_id: null });
  });

  it("returns sequential vc_<n> event ids shared across all command kinds", () => {
    const { session, sideband } = setup();
    expect(session.send({ kind: "thinking", content: "a", delegationId: null })).toBe("vc_1");
    expect(session.send({ kind: "commentary", content: "b", delegationId: null })).toBe("vc_2");
    session.mute();
    expect(sideband.sent.map((e) => e.event_id)).toEqual(["vc_1", "vc_2", "vc_3"]);
  });
});

describe("mute and unmute", () => {
  it("sends the input-audio mute and unmute commands", () => {
    const { session, sideband } = setup();
    session.mute();
    session.unmute();
    expect(sideband.sent).toEqual([
      { type: "session.input_audio.mute", event_id: "vc_1" },
      { type: "session.input_audio.unmute", event_id: "vc_2" },
    ]);
  });
});

describe("close handshake", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends session.close and resolves when session.closed arrives", async () => {
    const { session, sideband } = setup();
    let resolved = false;
    const done = session.close().then(() => {
      resolved = true;
    });
    expect(sideband.sent).toEqual([{ type: "session.close", event_id: "vc_1" }]);
    await Promise.resolve();
    expect(resolved).toBe(false);

    sideband.receive(closedEvent);
    await done;
    expect(resolved).toBe(true);
    expect(sideband.closeCalls).toBe(1);
  });

  it("gives up after 15 seconds without session.closed and releases the sideband", async () => {
    expect(CLOSE_TIMEOUT_MS).toBe(15_000);
    const { session, sideband } = setup();
    let resolved = false;
    const done = session.close().then(() => {
      resolved = true;
    });

    await vi.advanceTimersByTimeAsync(14_999);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(resolved).toBe(true);
    expect(sideband.closeCalls).toBe(1);
  });

  it("ignores a retired sideband's speech and errors while retaining its close reason", async () => {
    const { session, sideband } = setup();
    const transcript = vi.fn();
    const closed = vi.fn();
    const error = vi.fn();
    session.on("error", error);
    session.on("outputTranscript", transcript);
    session.on("closed", closed);

    const done = session.close();
    await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS);
    await done;

    sideband.receive({
      type: "session.output_transcript.delta",
      event_id: "late-output",
      delta: "Old call speech.",
      start_ms: 100,
      end_ms: 200,
    });
    sideband.fail(new Error("Old transport closed."));
    sideband.receive(closedEvent);
    expect(transcript).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledExactlyOnceWith(closedEvent);
  });

  it("resolves early if the sideband drops mid-handshake", async () => {
    const { session, sideband } = setup();
    const done = session.close();
    sideband.drop();
    await done;
    expect(sideband.closeCalls).toBe(1);
  });

  it("is idempotent: repeated calls share one handshake", async () => {
    const { session, sideband } = setup();
    const first = session.close();
    const second = session.close();
    expect(second).toBe(first);
    sideband.receive(closedEvent);
    await first;
    expect(sideband.sent.filter((e) => e.type === "session.close")).toHaveLength(1);
  });

  it("resolves immediately without a second session.close if the session already closed", async () => {
    const { session, sideband } = setup();
    sideband.receive(closedEvent);
    await session.close();
    expect(sideband.sent).toEqual([]);
  });
});

describe("buildSessionConfig", () => {
  const config = buildSessionConfig({
    model: "gpt-live-1",
    voice: "marin",
    instructions: "be brief",
  });

  it("selects client delegation with an acknowledgement delay", () => {
    expect(config.delegation).toEqual({ type: "client", acknowledgement_delay_ms: 800 });
  });

  it("honours an explicit acknowledgement delay", () => {
    const custom = buildSessionConfig({
      model: "gpt-live-1",
      voice: "marin",
      instructions: "x",
      acknowledgementDelayMs: 250,
    });
    expect(custom.delegation).toEqual({ type: "client", acknowledgement_delay_ms: 250 });
  });

  it("sets model, instructions and voice", () => {
    expect(config.model).toBe("gpt-live-1");
    expect(config.instructions).toBe("be brief");
    expect(config.audio).toEqual({ output: { voice: "marin" } });
  });

  it("omits both wire fields when standby is disabled", () => {
    expect(config).not.toHaveProperty("wake_policy");
    expect(config).not.toHaveProperty("idle_timeout_s");
  });

  it("puts the standby timeout at session scope and the VAD threshold in the speech policy", () => {
    const custom = buildSessionConfig({
      model: "gpt-live-1.1", voice: "marin", instructions: "be brief",
      standby: { idleTimeoutS: 8, vadThreshold: 0.6 },
    });
    expect(custom.wake_policy).toEqual({ type: "speech", vad_threshold: 0.6 });
    expect(custom.idle_timeout_s).toBe(8);
  });

  it("leaves the VAD threshold to OpenAI when omitted", () => {
    const custom = buildSessionConfig({
      model: "gpt-live-1.1", voice: "marin", instructions: "be brief",
      standby: { idleTimeoutS: 8 },
    });
    expect(custom.wake_policy).toStrictEqual({ type: "speech" });
    expect(custom.idle_timeout_s).toBe(8);
  });

  it("regression: keeps raw OpenAI errors off the browser data channel", () => {
    expect(config.client?.data_channel).toEqual({
      allowed_client_events: ["session.close", "session.input_audio.mute", "session.input_audio.unmute"],
      allowed_server_events: [
        { type: "session.started" },
        { type: "session.closed" },
        { type: "session.input_transcript.delta" },
        { type: "session.output_transcript.delta" },
      ],
    });
    expect(BROWSER_VISIBLE_SERVER_EVENTS).not.toContain("error");
    expect(BROWSER_VISIBLE_SERVER_EVENTS).not.toContain("session.delegation.created");
  });
});

describe("LiveVoiceSession.create", () => {
  it("creates the session with the offer and exposes the answer and id from the response", async () => {
    const sideband = new FakeSideband();
    const requests: LiveCreateParams[] = [];
    const connected: string[] = [];
    const session = await LiveVoiceSession.create(
      {
        apiKey: "sk-test",
        model: "gpt-live-1",
        voice: "marin",
        instructions: "hi",
        sdpOffer: "v=0 offer",
      },
      {
        createSession: (params) => {
          requests.push(params);
          return Promise.resolve({
            session: { id: "live_sess_42" },
            transport: { type: "webrtc", sdp: "v=0 answer" },
          });
        },
        connect: (id) => {
          connected.push(id);
          return sideband;
        },
      },
    );

    expect(session.sessionId).toBe("live_sess_42");
    expect(session.sdpAnswer).toBe("v=0 answer");
    expect(connected).toEqual(["live_sess_42"]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.transport).toEqual({ type: "webrtc", sdp: "v=0 offer" });
    expect(requests[0]?.session.model).toBe("gpt-live-1");
  });

  it("rejects, and never attaches a sideband, when session creation fails", async () => {
    const connect = vi.fn();
    await expect(
      LiveVoiceSession.create(
        {
          apiKey: "sk-test",
          model: "gpt-live-1",
          voice: "marin",
          instructions: "hi",
          sdpOffer: "bad",
        },
        { createSession: () => Promise.reject(new Error("400 invalid sdp")), connect },
      ),
    ).rejects.toThrow("The call couldn't start at OpenAI. Try again.");
    expect(connect).not.toHaveBeenCalled();
  });
});

describe("LiveVoiceSession.create retries", () => {
  const opts = { apiKey: "sk-test", model: "gpt-live-1", voice: "marin", instructions: "hi", sdpOffer: "o" };
  const provider = (status: number): APIError =>
    APIError.generate(status, { error: { message: "x" } }, undefined, new Headers());
  const answer = { session: { id: "live_1" }, transport: { type: "webrtc", sdp: "a" } } as const;

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("retries a rate-limited create, telling the caller each time, then opens one session", async () => {
    const createSession = vi.fn()
      .mockRejectedValueOnce(provider(429))
      .mockRejectedValueOnce(provider(429))
      .mockResolvedValueOnce(answer);
    const told: unknown[] = [];
    const created = LiveVoiceSession.create({ ...opts, onCreateRetry: (r) => told.push(r) }, { createSession, connect: () => new FakeSideband() });
    await vi.advanceTimersByTimeAsync(4_000);
    expect((await created).sessionId).toBe("live_1");
    expect(createSession).toHaveBeenCalledTimes(3);
    expect(told).toEqual([{ attempt: 1, of: 2, delayMs: 1_000 }, { attempt: 2, of: 2, delayMs: 3_000 }]);
  });

  it("fails with the rate-limit reason once the retries are used up", async () => {
    const createSession = vi.fn().mockRejectedValue(provider(429));
    const created = LiveVoiceSession.create(opts, { createSession, connect: () => new FakeSideband() });
    const outcome = expect(created).rejects.toThrow("OpenAI is limiting requests (429)");
    await vi.advanceTimersByTimeAsync(4_000);
    await outcome;
    expect(createSession).toHaveBeenCalledTimes(3);
  });

  it.each([500, 503])("never retries a %i, which may follow a session the provider opened", async (status) => {
    const createSession = vi.fn().mockRejectedValue(provider(status));
    await expect(LiveVoiceSession.create(opts, { createSession, connect: () => new FakeSideband() })).rejects.toThrow();
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it("does not retry a 429 that says the quota is spent", async () => {
    const quota = APIError.generate(429, { error: { code: "insufficient_quota", message: "x" } }, undefined, new Headers());
    const createSession = vi.fn().mockRejectedValue(quota);
    await expect(LiveVoiceSession.create(opts, { createSession, connect: () => new FakeSideband() })).rejects.toThrow();
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it("stops waiting between retries when the call is cancelled", async () => {
    const createSession = vi.fn().mockRejectedValue(provider(429));
    const abort = new AbortController();
    const created = LiveVoiceSession.create(opts, { createSession, connect: () => new FakeSideband() }, abort.signal);
    const outcome = expect(created).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10);
    abort.abort();
    await vi.advanceTimersByTimeAsync(0);
    await outcome;
    expect(createSession).toHaveBeenCalledTimes(1);
  });
});

describe("boundCloseReason", () => {
  // @see https://www.rfc-editor.org/rfc/rfc6455#section-5.5 (a close frame's reason is at most 123 bytes)
  it("leaves a reason within 123 bytes unchanged", () => {
    expect(CLOSE_REASON_MAX_BYTES).toBe(123);
    expect(boundCloseReason("idle timeout")).toBe("idle timeout");
    expect(boundCloseReason("a".repeat(123))).toBe("a".repeat(123));
  });

  it("cuts a longer reason to 123 bytes", () => {
    expect(boundCloseReason("a".repeat(500))).toBe("a".repeat(123));
  });

  it("never cuts inside a multi-byte character", () => {
    // 'é' is 2 bytes: 61 of them are 122 bytes; the 62nd would straddle the 123-byte limit.
    expect(boundCloseReason("é".repeat(200))).toBe("é".repeat(61));
  });
});
