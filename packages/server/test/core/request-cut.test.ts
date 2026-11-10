/**
 * Where the delegation router cuts a spoken request out of the user's transcript, through the
 * router's own inputs (transcript deltas and `session.delegation.created`).
 *
 * GPT-Live's contract, which these tests script: a delegation carries only `offset_ms`, "the
 * position on the Live session timeline where the delegation was created", and transcript
 * fragments "arrive for intervals that contain text, and delivery can be uneven". So the model can
 * delegate inside the user's last word, and that word's fragment arrives after the delegation.
 *
 * Regression tests for D68 item 3: the last word of an utterance landed at the start of the next
 * request, and a fragment that started before the cut but arrived after it was in neither.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 */
import type { DelegationCreatedEvent, InputTranscriptDeltaEvent } from "openai/resources/live/live";
import { describe, expect, it } from "vitest";
import type { AgentAdapter } from "../../src/bridge/agent-adapter.js";
import { DEFAULT_SPEECH_SETTLE, DelegationRouter, type SpeechSettleTimings } from "../../src/core/delegation-router.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";

interface Timer {
  readonly fn: () => void;
  readonly ms: number;
  cancelled: boolean;
}

interface Rig {
  readonly router: DelegationRouter;
  /** The user's words of each request handed over, in order. */
  readonly handed: { id: string; words: string }[];
  readonly events: EmitInput<EventKind>[];
  readonly timers: Timer[];
  nowMs: number;
}

const START_MS = 1_000_000;

function rig(speechSettle?: SpeechSettleTimings): Rig {
  const r: Rig = { router: undefined as unknown as DelegationRouter, handed: [], events: [], timers: [], nowMs: START_MS };
  const agent: AgentAdapter = {
    post: (request) => {
      const words = request.exchange
        .filter((line) => line.speaker === "user")
        .map((line) => line.text)
        .join(" ");
      r.handed.push({ id: request.id, words });
      return Promise.resolve();
    },
    withdraw: () => true,
    postMessage: () => Promise.resolve(),
    interrupt: () => Promise.resolve(false),
    events: { subscribe: () => () => undefined },
    answerPermission: () => false,
    describe: () => ({
      platform: "claude-code",
      session: { id: "s_1", label: "test", cwd: null, reachable: true, activitySeen: true },
      capabilities: { interrupt: false, permissionsByVoice: true },
    }),
    close: () => undefined,
  };
  (r as { router: DelegationRouter }).router = new DelegationRouter({
    agent: () => agent,
    sendVoice: () => true,
    hangUp: () => Promise.resolve(),
    ui: () => undefined,
    emit: (event) => {
      r.events.push(event);
    },
    now: () => r.nowMs,
    setTimer: (fn, ms) => {
      const timer: Timer = { fn, ms, cancelled: false };
      r.timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    ...(speechSettle === undefined ? {} : { speechSettle }),
  });
  r.router.onVoiceStarted(START_MS, null);
  return r;
}

let seq = 0;
function words(text: string, start: number, end: number): InputTranscriptDeltaEvent {
  return { type: "session.input_transcript.delta", event_id: `in_${String(seq++)}`, delta: text, start_ms: start, end_ms: end };
}

function delegation(id: string, offset: number): DelegationCreatedEvent {
  return { type: "session.delegation.created", event_id: `ev_${id}`, offset_ms: offset, delegation: { id, target: "client", type: "delegation" } };
}

/** Runs the newest live timer of `ms` at session time `atMs`, as the clock reaching it would. */
function fire(r: Rig, ms: number, atMs: number): void {
  const timer = r.timers.findLast((t) => t.ms === ms && !t.cancelled);
  if (timer === undefined) throw new Error(`no live ${String(ms)} ms timer`);
  r.nowMs = START_MS + atMs;
  timer.cancelled = true;
  timer.fn();
}

async function microtasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

const OFF: SpeechSettleTimings = { quietMs: 0, capMs: 0 };

describe("a request cut inside the user's turn (bug: the last word slipped into the next request)", () => {
  it("waits for the final word that arrives after the delegation, and the next request does not start with it", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.nowMs = START_MS + 2700;
    r.router.onInputTranscript(words("Is that a one-time thing, or per call", 1000, 2700));
    r.nowMs = START_MS + 2800;
    const first = r.router.onDelegation(delegation("d_1", 2800));
    await microtasks();
    expect(r.handed).toEqual([]); // still waiting for the turn to end
    r.nowMs = START_MS + 3300;
    r.router.onInputTranscript(words(" basis?", 2850, 3200)); // the final word, after the cut
    fire(r, 400, 3700);
    await first;
    expect(r.handed).toEqual([{ id: "d_1", words: "Is that a one-time thing, or per call basis?" }]);

    r.router.onInputTranscript(words("Also check the logs.", 6000, 7000));
    await r.router.onDelegation(delegation("d_2", 9000));
    expect(r.handed[1]).toEqual({ id: "d_2", words: "Also check the logs." });
  });

  it("records how long it waited and when the last fragment came", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.router.onInputTranscript(words("Run the", 1000, 1500));
    r.nowMs = START_MS + 1600;
    const pending = r.router.onDelegation(delegation("d_1", 1600));
    await microtasks();
    r.nowMs = START_MS + 1900;
    r.router.onInputTranscript(words(" tests", 1550, 1800));
    fire(r, 400, 2300);
    await pending;
    const settled = r.events.find((e) => e.kind === "request.settled");
    expect(settled?.ids).toEqual({ request: "d_1" });
    expect(settled?.data).toEqual({ waitedMs: 700, fragments: 1, lastFragmentMs: 300, capped: false });
  });

  it("stops waiting at the cap while the user keeps talking", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.router.onInputTranscript(words("one", 1000, 1500));
    r.nowMs = START_MS + 1600;
    const pending = r.router.onDelegation(delegation("d_1", 1600));
    await microtasks();
    for (const at of [1900, 2200, 2500, 2800]) {
      r.nowMs = START_MS + at;
      r.router.onInputTranscript(words(" more", at - 250, at - 50));
    }
    fire(r, 1500, 3100);
    await pending;
    expect(r.handed[0]?.words).toBe("one more more more more");
    expect(r.events.find((e) => e.kind === "request.settled")?.data).toMatchObject({ capped: true, waitedMs: 1500, fragments: 4 });
    // Both settle timers are gone once the wait ends (the request's confirmation window remains).
    expect(r.timers.filter((t) => !t.cancelled && (t.ms === 400 || t.ms === 1500))).toEqual([]);
  });

  it("hands over at once when the user's turn had already ended", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.router.onInputTranscript(words("List the files.", 1000, 2000));
    await r.router.onDelegation(delegation("d_1", 3500)); // 1500 ms after the speech: past the turn gap
    expect(r.handed).toEqual([{ id: "d_1", words: "List the files." }]);
    expect(r.events.some((e) => e.kind === "request.settled")).toBe(false);
  });

  it("cuts a second delegation only after the first one's wait, so it never takes the first one's words", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.router.onInputTranscript(words("first", 1000, 1500));
    r.nowMs = START_MS + 1600;
    const first = r.router.onDelegation(delegation("d_1", 1600));
    await microtasks();
    r.nowMs = START_MS + 1800;
    r.router.onInputTranscript(words(" part", 1550, 1750));
    const second = r.router.onDelegation(delegation("d_2", 1800));
    fire(r, 400, 2200);
    await first;
    await microtasks();
    // d_2's own settle runs after d_1's cut.
    fire(r, 400, 2600);
    await second;
    expect(r.handed.map((h) => h.id)).toEqual(["d_1", "d_2"]);
    expect(r.handed[0]?.words).toBe("first part");
    expect(r.handed[1]?.words).toBe("first part"); // nothing new: the model's re-delegation repeats the turn
  });

  it("uses the default settle when none is given", () => {
    expect(DEFAULT_SPEECH_SETTLE.capMs).toBeGreaterThan(DEFAULT_SPEECH_SETTLE.quietMs);
  });
});

describe("a fragment that arrives after its request was cut (bug: late words vanished from every request)", () => {
  it("goes to the next request instead of nowhere, and is recorded as late speech", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("And keep it", 1000, 1500));
    r.nowMs = START_MS + 2000;
    await r.router.onDelegation(delegation("d_1", 2000));
    r.nowMs = START_MS + 2600;
    r.router.onInputTranscript(words(" short.", 1600, 1900)); // started before the cut, arrived after
    r.router.onInputTranscript(words("Thanks.", 5000, 5500));
    await r.router.onDelegation(delegation("d_2", 5600));
    expect(r.handed).toEqual([
      { id: "d_1", words: "And keep it" },
      { id: "d_2", words: "short. Thanks." },
    ]);
    const late = r.events.filter((e) => e.kind === "request.late-speech");
    expect(late.map((e) => [e.ids, e.data])).toEqual([[{ request: "d_1" }, { sinceDelegationMs: 600, chars: 7 }]]);
  });

  it("is not reported late when it is new speech after the cut", () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Run the tests.", 1000, 1500));
    void r.router.onDelegation(delegation("d_1", 1600));
    r.router.onInputTranscript(words("Something else entirely.", 6000, 7000));
    expect(r.events.some((e) => e.kind === "request.late-speech")).toBe(false);
  });
});

/**
 * Timing telemetry for judging how long a request must wait for the user's last words: where the
 * transcript stood when the delegation arrived, and when the user's speech came after the
 * hand-over. Timings and counts only: no event carries the user's words.
 */
describe("cut timing telemetry", () => {
  const kinds = (r: Rig, kind: EventKind): EmitInput<EventKind>[] => r.events.filter((e) => e.kind === kind);

  it("records the delegation's offset and how far the latest fragment reached past it", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Is that a one-time thing, or per call", 1000, 2700));
    await r.router.onDelegation(delegation("d_1", 2800));
    expect(kinds(r, "request.delegation-timing").map((e) => [e.ids?.request, e.data])).toEqual([["d_1", { offsetMs: 2800, latestEndMinusOffsetMs: -100 }]]);
  });

  it("records a fragment ending past the offset as a positive reach, and none as null", async () => {
    const r = rig(OFF);
    await r.router.onDelegation(delegation("d_0", 500));
    r.router.onInputTranscript(words("fix the parser", 1000, 3100));
    await r.router.onDelegation(delegation("d_1", 2800));
    expect(kinds(r, "request.delegation-timing").map((e) => e.data)).toEqual([
      { offsetMs: 500, latestEndMinusOffsetMs: null },
      { offsetMs: 2800, latestEndMinusOffsetMs: 300 },
    ]);
  });

  it("times each fragment after the hand-over against the request's offset", async () => {
    const r = rig(OFF);
    r.nowMs = START_MS + 2700;
    r.router.onInputTranscript(words("Is that a one-time thing, or per call", 1000, 2700));
    r.nowMs = START_MS + 2800;
    await r.router.onDelegation(delegation("d_1", 2800));
    r.nowMs = START_MS + 3300;
    r.router.onInputTranscript(words(" basis?", 2850, 3200));
    expect(kinds(r, "request.speech-after-handover").map((e) => [e.ids?.request, e.data])).toEqual([
      ["d_1", { sinceHandoverMs: 500, startMinusOffsetMs: 50, endMinusOffsetMs: 400 }],
    ]);
  });

  it("stops timing after the window, and after the most fragments it records per hand-over", async () => {
    const r = rig(OFF);
    r.nowMs = START_MS + 1000;
    r.router.onInputTranscript(words("fix the parser", 200, 900));
    await r.router.onDelegation(delegation("d_1", 1000));
    for (let i = 0; i < 12; i++) {
      r.nowMs = START_MS + 1100 + i * 100;
      r.router.onInputTranscript(words(" and more", 1100 + i * 100, 1180 + i * 100));
    }
    expect(kinds(r, "request.speech-after-handover")).toHaveLength(8);

    const r2 = rig(OFF);
    r2.nowMs = START_MS + 1000;
    r2.router.onInputTranscript(words("fix the parser", 200, 900));
    await r2.router.onDelegation(delegation("d_1", 1000));
    r2.nowMs = START_MS + 1000 + 5_001;
    r2.router.onInputTranscript(words("later", 6000, 6400));
    expect(kinds(r2, "request.speech-after-handover")).toEqual([]);
  });

  it("does not time speech from after a re-bind against a request from before it", async () => {
    const r = rig(OFF);
    r.nowMs = START_MS + 1000;
    r.router.onInputTranscript(words("fix the parser", 200, 900));
    await r.router.onDelegation(delegation("d_1", 1000));
    expect(r.handed).toHaveLength(1);
    r.router.onSessionBound();
    r.nowMs = START_MS + 1500;
    r.router.onInputTranscript(words("hello", 1400, 1500));
    expect(kinds(r, "request.speech-after-handover")).toEqual([]);
  });

  it("carries no words in either event", async () => {
    const r = rig(OFF);
    r.nowMs = START_MS + 2700;
    r.router.onInputTranscript(words("secret plans", 1000, 2700));
    r.nowMs = START_MS + 2800;
    await r.router.onDelegation(delegation("d_1", 2800));
    r.nowMs = START_MS + 3000;
    r.router.onInputTranscript(words(" more secret plans", 2850, 3000));
    const timing = [...kinds(r, "request.delegation-timing"), ...kinds(r, "request.speech-after-handover")];
    expect(timing).toHaveLength(2);
    for (const e of timing) expect(JSON.stringify(e)).not.toContain("secret");
  });
});
