/**
 * Where the delegation router cuts a spoken request out of the user's transcript, through the
 * router's own inputs (transcript deltas and `session.delegation.created`).
 *
 * GPT-Live's contract, which these tests script: a delegation carries only `offset_ms`, "the
 * position on the Live session timeline where the delegation was created", and transcript
 * fragments "arrive for intervals that contain text, and delivery can be uneven". So the model can
 * delegate inside the user's last word, and that word's fragment arrives after the delegation.
 *
 * Regression tests for a bug from a real call: the last word of an utterance landed at the start of the next
 * request, and a fragment that started before the cut but arrived after it was in neither.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 */
import { DEFAULT_DELIVERY_CONFIRM_MS } from "../../src/bridge/agent-adapter.js";
import { adapterDelivery, unboundAgent } from "../support/adapter-delivery.js";
import type { DelegationCreatedEvent, InputTranscriptDeltaEvent } from "openai/resources/live/live";
import type { RequestContinuation } from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import type { AgentAdapter } from "../../src/bridge/agent-adapter.js";
import { DEFAULT_SPEECH_SETTLE, DelegationRouter, MISSING_WORDS_GRACE_MS, type SpeechSettleTimings } from "../../src/core/delegation-router.js";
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
  /** What each handed-over request says it carries on, by its id; only those that do. */
  readonly continued: Map<string, RequestContinuation>;
  readonly events: EmitInput<EventKind>[];
  /** Everything sent to the voice model, in order. */
  readonly voice: { readonly kind: string; readonly delegationId: string | null; readonly content: string }[];
  readonly timers: Timer[];
  nowMs: number;
}

const START_MS = 1_000_000;

function rig(speechSettle?: SpeechSettleTimings, replyHeardWindowMs?: number): Rig {
  const r: Rig = { router: undefined as unknown as DelegationRouter, handed: [], continued: new Map(), events: [], voice: [], timers: [], nowMs: START_MS };
  const agent: AgentAdapter = {
    ...adapterDelivery(),
    post: (request) => {
      const words = request.exchange
        .filter((line) => line.speaker === "user")
        .map((line) => line.text)
        .join(" ");
      r.handed.push({ id: request.id, words });
      if (request.continues !== undefined) r.continued.set(request.id, request.continues);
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
  (r as { router: DelegationRouter }).router = new DelegationRouter({ ...unboundAgent,
    agent: () => agent,
    sendVoice: (command) => {
      r.voice.push({ kind: command.kind, delegationId: command.delegationId, content: command.content });
      return true;
    },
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
    ...(replyHeardWindowMs === undefined ? {} : { replyHeardWindowMs }),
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
    expect(settled?.data).toEqual({ waitedFor: "turn-end", waitedMs: 700, fragments: 1, lastFragmentMs: 300, capped: false });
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

  // "fix the parser and the docs" with no pause, delegated after "fix the" and again
  // during "and the docs". The first cut waits and claims the whole turn; the second, with
  // nothing left to claim, repeated it, so Claude was handed one instruction twice.
  it("treats a second delegation inside a turn the first one claimed as that request, handing nothing new (bug: the same request handed over twice)", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.router.onInputTranscript(words("fix the", 1000, 1400));
    r.nowMs = START_MS + 1450;
    const first = r.router.onDelegation(delegation("d_a", 1450));
    await microtasks();
    r.nowMs = START_MS + 1800;
    r.router.onInputTranscript(words(" parser", 1450, 1800));
    r.nowMs = START_MS + 2200;
    const second = r.router.onDelegation(delegation("d_b", 2200));
    r.nowMs = START_MS + 2600;
    r.router.onInputTranscript(words(" and the docs", 1850, 2600));
    fire(r, 400, 3000);
    await first;
    await microtasks();
    fire(r, 400, 3400); // d_b's own wait, after d_a's cut
    await second;
    expect(r.handed).toEqual([{ id: "d_a", words: "fix the parser and the docs" }]);
    expect(r.events.filter((e) => e.kind === "request.repeated").map((e) => [e.ids, e.data])).toEqual([[{ request: "d_b" }, { repeatsInFlight: 1 }]]);
    // For analysis, in the file only; the bridge terminal is something the user sees.
    expect(r.events.filter((e) => e.kind === "request.repeated" || e.kind === "request.settled").map((e) => e.level)).toEqual(["debug", "debug", "debug"]);
    // The voice model's call for d_b is answered: the request is already with Claude.
    const forB = r.voice.filter((c) => c.delegationId === "d_b");
    expect(forB).toHaveLength(1);
    expect(forB[0]?.kind).toBe("thinking");
    expect(forB[0]?.content).toMatch(/^The request was handed to Claude Code, which is now working on it/u);
  });

  // A new request whose transcript came only after its delegation, while an earlier request was
  // still in flight, was taken for a word-less repeat of that request: the voice model said it
  // was with Claude, and Claude never got it.
  it("waits for the words of a delegation that arrives before its transcript, rather than calling it a repeat (bug: a new request swallowed as a repeat)", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.nowMs = START_MS + 2500;
    r.router.onInputTranscript(words("run the tests", 1000, 1500));
    await r.router.onDelegation(delegation("d_a", 2500)); // after the turn gap: handed over at once
    expect(r.handed).toEqual([{ id: "d_a", words: "run the tests" }]);

    r.nowMs = START_MS + 7600;
    const pending = r.router.onDelegation(delegation("d_b", 7600));
    await microtasks();
    expect(r.handed).toHaveLength(1); // nothing to hand over yet: its words are still on their way
    r.nowMs = START_MS + 8000;
    r.router.onInputTranscript(words("and also update the changelog", 5800, 7500));
    fire(r, 400, 8400);
    await pending;
    expect(r.handed).toEqual([
      { id: "d_a", words: "run the tests" },
      { id: "d_b", words: "and also update the changelog" },
    ]);
    expect(r.events.some((e) => e.kind === "request.repeated")).toBe(false);
    expect(r.events.some((e) => e.kind === "request.late-speech")).toBe(false);
    expect(r.voice.filter((c) => c.delegationId === "d_b").map((c) => c.content)).not.toContainEqual(expect.stringMatching(/^No spoken request text/u));
    const settled = r.events.find((e) => e.kind === "request.settled" && e.ids?.request === "d_b");
    expect(settled?.data).toEqual({ waitedFor: "words", waitedMs: 800, fragments: 1, lastFragmentMs: 400, capped: false });
  });

  // The stand-in's call: each request's words were stamped at the instant the model delegated
  // it, so its cut claimed none of them, was handed them anyway, and left them for the next
  // request, which reached Claude as both requests' words together.
  it("hands each request only its own words when they begin at its delegation (bug: a request's words handed over again with the next one)", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.nowMs = START_MS + 1000;
    r.router.onInputTranscript(words("Wait ten seconds, then tell me the branch.", 1000, 1000));
    const first = r.router.onDelegation(delegation("d_a", 1000));
    await microtasks();
    fire(r, 400, 1400);
    await first;
    r.nowMs = START_MS + 2513;
    r.router.onInputTranscript(words("Actually, tell me the latest commit instead.", 2512, 2512));
    const second = r.router.onDelegation(delegation("d_b", 2513));
    await microtasks();
    fire(r, 400, 2913);
    await second;
    expect(r.handed).toEqual([
      { id: "d_a", words: "Wait ten seconds, then tell me the branch." },
      { id: "d_b", words: "Actually, tell me the latest commit instead." },
    ]);
    expect(r.events.some((e) => e.kind === "request.repeated")).toBe(false);
  });

  it("asks for the request again when a delegation's words never arrive, after waiting no longer than the cap", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.nowMs = START_MS + 2500;
    r.router.onInputTranscript(words("run the tests", 1000, 1500));
    await r.router.onDelegation(delegation("d_a", 2500)); // after the turn gap: handed over at once
    r.nowMs = START_MS + 7600;
    const pending = r.router.onDelegation(delegation("d_b", 7600));
    await microtasks();
    // No fragment comes: no quiet window starts, so only the cap ends the wait.
    expect(r.timers.filter((t) => !t.cancelled && t.ms === 400)).toEqual([]);
    fire(r, 1500, 9100);
    await pending;
    expect(r.handed.map((h) => h.id)).toEqual(["d_a"]);
    expect(r.events.some((e) => e.kind === "request.repeated")).toBe(false);
    expect(r.events.filter((e) => e.kind === "request.no-text").map((e) => e.ids)).toEqual([{ request: "d_b" }]);
    expect(r.voice.filter((c) => c.delegationId === "d_b").map((c) => c.content)).toEqual([expect.stringMatching(/^No spoken request text was captured; ask the user to repeat/u)]);
    expect(r.events.find((e) => e.kind === "request.settled" && e.ids?.request === "d_b")?.data).toEqual({ waitedFor: "words", waitedMs: 1500, fragments: 0, lastFragmentMs: null, capped: true });
  });

  it("still hands over a second delegation's new words, and only those", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("fix the parser", 1000, 1800));
    await r.router.onDelegation(delegation("d_a", 1900));
    r.router.onInputTranscript(words(" and the docs", 1850, 2400));
    await r.router.onDelegation(delegation("d_b", 2500));
    expect(r.handed).toEqual([
      { id: "d_a", words: "fix the parser" },
      { id: "d_b", words: "and the docs" },
    ]);
    expect(r.events.some((e) => e.kind === "request.repeated")).toBe(false);
  });

  // D_b's wait began only when d_a's ended and got a full cap of its own, so it
  // waited 3000 ms after its delegation where the cap promises 1500.
  it("counts each wait's cap from its own delegation, so a second one in the turn waits no longer in all (bug: the second waited twice the cap)", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.router.onInputTranscript(words("one", 1000, 1500));
    r.nowMs = START_MS + 1600;
    const first = r.router.onDelegation(delegation("d_1", 1600));
    await microtasks();
    r.nowMs = START_MS + 2500;
    r.router.onInputTranscript(words(" two", 2300, 2450));
    const second = r.router.onDelegation(delegation("d_2", 2500));
    fire(r, 1500, 3100);
    await first;
    await microtasks();
    // d_2 has waited 600 ms already (behind d_1): 900 ms of its cap remain.
    r.nowMs = START_MS + 3300;
    r.router.onInputTranscript(words(" three", 3150, 3300));
    fire(r, 900, 4000);
    await second;
    const settled = r.events.filter((e) => e.kind === "request.settled").map((e) => [e.ids?.request, e.data]);
    expect(settled).toEqual([
      ["d_1", { waitedFor: "turn-end", waitedMs: 1500, fragments: 1, lastFragmentMs: 900, capped: true }],
      ["d_2", { waitedFor: "turn-end", waitedMs: 1500, fragments: 1, lastFragmentMs: 800, capped: true }],
    ]);
  });

  it("hands over at once a delegation whose cap ran out while it waited behind another", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.router.onInputTranscript(words("one", 1000, 1500));
    r.nowMs = START_MS + 1600;
    const first = r.router.onDelegation(delegation("d_1", 1600));
    const second = r.router.onDelegation(delegation("d_2", 1600));
    await microtasks();
    fire(r, 1500, 3100);
    await first;
    await second;
    expect(r.events.filter((e) => e.kind === "request.settled").map((e) => e.data)).toEqual([
      { waitedFor: "turn-end", waitedMs: 1500, fragments: 0, lastFragmentMs: null, capped: true },
      { waitedFor: "turn-end", waitedMs: 1500, fragments: 0, lastFragmentMs: null, capped: true },
    ]);
    expect(r.timers.filter((t) => !t.cancelled && (t.ms === 400 || t.ms <= 1500))).toEqual([]);
  });

  // The call was moved to another session while a delegation waited; its cut then
  // took the words said to the new session and handed them over under the old delegation's id.
  it("never hands a delegation from before a re-bind to the session bound during its wait (bug: the old request reached the new session)", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.router.onInputTranscript(words("check the build", 1000, 1500));
    r.nowMs = START_MS + 1600;
    const pending = r.router.onDelegation(delegation("d_1", 1600));
    await microtasks();
    r.nowMs = START_MS + 1800;
    r.router.onSessionBound({ sameSession: false, previous: null });
    r.nowMs = START_MS + 2400;
    r.router.onInputTranscript(words("now list the files", 1900, 2400));
    fire(r, 400, 2800);
    await pending;
    expect(r.handed).toEqual([]);
    expect(r.events.filter((e) => e.kind === "request.rebound-before-handover").map((e) => [e.level, e.ids])).toEqual([["debug", { request: "d_1" }]]);
    // The same line as for a request in flight at the re-bind.
    expect(r.voice.filter((c) => c.delegationId === "d_1")).toEqual([
      {
        kind: "commentary",
        delegationId: "d_1",
        content: "Agent Vox was re-attached to a Claude Code session, so it no longer follows the request in progress; it may not have run. Tell the user and offer to send it again.",
      },
    ]);
    // The words said after the bind reach the new session once, under the next delegation.
    await r.router.onDelegation(delegation("d_2", 3500));
    expect(r.handed).toEqual([{ id: "d_2", words: "now list the files" }]);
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

  // Every late fragment was its own event, so one missed phrase counted many times.
  it("records late speech once per request, however many of its fragments came late (bug: each fragment counted)", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("And keep it", 1000, 1500));
    r.nowMs = START_MS + 2000;
    await r.router.onDelegation(delegation("d_1", 2000));
    r.nowMs = START_MS + 2400;
    r.router.onInputTranscript(words(" short", 1600, 1750));
    r.nowMs = START_MS + 2600;
    r.router.onInputTranscript(words(" and brief", 1760, 1950));
    expect(r.events.filter((e) => e.kind === "request.late-speech").map((e) => [e.level, e.data])).toEqual([["debug", { sinceDelegationMs: 400, chars: 6 }]]);
  });

  // The user talking straight on after a cut was logged as the request's late speech.
  it("is not reported late when the user talks on in the same breath after the cut (bug: talking on counted as late)", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Run the tests", 1000, 1500));
    r.nowMs = START_MS + 1600;
    await r.router.onDelegation(delegation("d_1", 1600));
    r.nowMs = START_MS + 2200;
    r.router.onInputTranscript(words(" and then the lint", 1700, 2200));
    expect(r.events.some((e) => e.kind === "request.late-speech")).toBe(false);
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
 * The bridge cannot unsend a request, so words that come after it can only follow it. The
 * requirement: they are never presented to the agent as a request of their own.
 */
describe("words that carry on a request already handed over (bug: the end of a request became a second request)", () => {
  it("names the earlier request and its words when the end of its utterance arrives after the hand-over", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Delete the draft", 1000, 1500));
    await r.router.onDelegation(delegation("d_1", 2000));
    r.router.onInputTranscript(words(" from yesterday", 1550, 1950));
    await r.router.onDelegation(delegation("d_2", 2600));
    expect(r.handed).toEqual([{ id: "d_1", words: "Delete the draft" }, { id: "d_2", words: "from yesterday" }]);
    expect([...r.continued]).toEqual([["d_2", { requestId: "d_1", earlierWords: "Delete the draft", words: "from yesterday" }]]);
  });

  it("does so when the end came after the settle cap, starting past the delegation", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Delete the draft", 1000, 1500));
    await r.router.onDelegation(delegation("d_1", 1500));
    r.router.onInputTranscript(words(" from yesterday", 1600, 2100));
    await r.router.onDelegation(delegation("d_2", 2200));
    expect(r.continued.get("d_2")).toEqual({ requestId: "d_1", earlierWords: "Delete the draft", words: "from yesterday" });
  });

  it("marks only the late words when the next request also holds new ones", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Delete the draft", 1000, 1500));
    await r.router.onDelegation(delegation("d_1", 2000));
    r.router.onInputTranscript(words(" from yesterday.", 1550, 1950));
    r.router.onInputTranscript(words("Then run the tests.", 8000, 9000));
    await r.router.onDelegation(delegation("d_2", 9100));
    expect(r.handed[1]?.words).toBe("from yesterday. Then run the tests.");
    expect(r.continued.get("d_2")?.words).toBe("from yesterday.");
  });

  it("says nothing of the kind for a request spoken on its own", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Delete the draft.", 1000, 1500));
    await r.router.onDelegation(delegation("d_1", 1600));
    r.router.onInputTranscript(words("Run the tests.", 5000, 5500));
    await r.router.onDelegation(delegation("d_2", 5600));
    expect(r.continued.size).toBe(0);
  });

  it("hands nothing over when all that came late is punctuation", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Delete the draft", 1000, 1500));
    await r.router.onDelegation(delegation("d_1", 2000));
    r.router.onInputTranscript(words(".", 1510, 1550));
    await r.router.onDelegation(delegation("d_2", 2400));
    expect(r.handed.map((h) => h.id)).toEqual(["d_1"]);
    expect(r.events.filter((e) => e.kind === "request.repeated").map((e) => e.ids)).toEqual([{ request: "d_2" }]);
  });

  // A late full stop was taken for words, so an unrelated request was tied to the earlier one.
  it("is not triggered by late punctuation before an unrelated request", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Delete the draft", 1000, 1500));
    await r.router.onDelegation(delegation("d_1", 2000));
    r.router.onInputTranscript(words(".", 1510, 1550));
    r.router.onInputTranscript(words("Run the tests.", 60_000, 61_000));
    await r.router.onDelegation(delegation("d_2", 61_100));
    expect(r.handed[1]?.id).toBe("d_2");
    expect(r.continued.size).toBe(0);
  });

  it("names the request the agent has, not a repeat that took only punctuation in between", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Delete the draft", 1000, 1500));
    await r.router.onDelegation(delegation("d_1", 2000));
    r.router.onInputTranscript(words(",", 1510, 1540));
    await r.router.onDelegation(delegation("d_2", 2200));
    r.router.onInputTranscript(words(" from yesterday", 1560, 1950));
    await r.router.onDelegation(delegation("d_3", 2600));
    expect(r.continued.get("d_3")).toEqual({ requestId: "d_1", earlierWords: "Delete the draft", words: "from yesterday" });
  });

  it("is not claimed of a separate request spoken straight after a finished sentence", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Run the tests.", 1000, 1500));
    await r.router.onDelegation(delegation("d_1", 1600));
    r.router.onInputTranscript(words("What's the weather?", 2300, 3100));
    await r.router.onDelegation(delegation("d_2", 3200));
    expect(r.handed.map((h) => h.id)).toEqual(["d_1", "d_2"]);
    expect(r.continued.size).toBe(0);
  });

  it("is not claimed of a separate request spoken after a pause, though the transcript has no full stop", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Run the tests", 1000, 1500));
    await r.router.onDelegation(delegation("d_1", 1600));
    r.router.onInputTranscript(words(" check the logs", 2000, 2800)); // 500 ms later
    await r.router.onDelegation(delegation("d_2", 2900));
    expect(r.handed.map((h) => h.id)).toEqual(["d_1", "d_2"]);
    expect(r.continued.size).toBe(0);
  });

  it("sends no note when a waiting delegation takes the words", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Delete the draft", 1000, 1500));
    await r.router.onDelegation(delegation("d_1", 2000));
    r.router.onInputTranscript(words(" from yesterday", 1550, 1950));
    await r.router.onDelegation(delegation("d_2", 2600));
    const before = r.voice.length;
    fire(r, MISSING_WORDS_GRACE_MS, 4000);
    expect(r.voice.slice(before)).toEqual([]);
  });

  it("sends no note while the user is still talking", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Delete the draft", 1000, 1500));
    await r.router.onDelegation(delegation("d_1", 1500));
    r.router.onInputTranscript(words(" from yesterday", 1600, 2000));
    const armed = r.timers.findLast((t) => t.ms === MISSING_WORDS_GRACE_MS);
    r.router.onInputTranscript(words(" and the one", 2100, 2600));
    expect(armed?.cancelled).toBe(true);
    expect(r.timers.filter((t) => t.ms === MISSING_WORDS_GRACE_MS && !t.cancelled)).toHaveLength(1);
  });

  it("stops waiting for the words when the bridge is re-bound or the conversation ends", async () => {
    for (const end of [
      (r: Rig) => { r.router.onSessionBound({ sameSession: true, previous: null }); },
      (r: Rig) => { r.router.endConversation(); },
    ]) {
      const r = rig(OFF);
      r.router.onInputTranscript(words("Delete the draft", 1000, 1500));
      await r.router.onDelegation(delegation("d_1", 1500));
      r.router.onInputTranscript(words(" from yesterday", 1600, 2000));
      end(r);
      expect(r.timers.some((t) => t.ms === MISSING_WORDS_GRACE_MS && !t.cancelled)).toBe(false);
    }
  });

  it("does not let a late question mark stand in for the words of the next request", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.router.onInputTranscript(words("Is the build green", 1000, 1500));
    r.nowMs = START_MS + 5000;
    await r.router.onDelegation(delegation("d_1", 5000));
    r.router.onInputTranscript(words("?", 1510, 1550));
    r.nowMs = START_MS + 20_000;
    const second = r.router.onDelegation(delegation("d_2", 20_000));
    await microtasks();
    r.nowMs = START_MS + 20_200;
    r.router.onInputTranscript(words("Delete the branch", 19_000, 19_900));
    fire(r, 400, 20_600);
    await second;
    expect(r.handed[1]?.id).toBe("d_2");
    expect(r.handed[1]?.words).toContain("Delete the branch");
  });

  it("leaves no punctuation behind to open the next request", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Is it green", 1050, 1500));
    r.router.onInputTranscript(words("?", 1500, 1550));
    await r.router.onDelegation(delegation("d_1", 1000));
    r.router.onInputTranscript(words("Delete the branch", 6000, 7000));
    await r.router.onDelegation(delegation("d_2", 7100));
    expect(r.handed.map((h) => h.words)).toEqual(["Is it green?", "Delete the branch"]);
  });

  it.each([
    ["one long fragment", [["Please do not", 1000, 2400]]],
    ["a run of short ones", [["Please", 1000, 1300], [" do", 1400, 1700], [" not", 1800, 2400]]],
  ] as const)("names the request whose opening words came late, as %s", async (_name, late) => {
    const r = rig(OFF);
    r.router.onInputTranscript(words(" delete the branch", 2500, 3500));
    await r.router.onDelegation(delegation("d_1", 3600));
    for (const [text, start, end] of late) r.router.onInputTranscript(words(text, start, end));
    await r.router.onDelegation(delegation("d_2", 4000));
    expect(r.continued.get("d_2")).toEqual({ requestId: "d_1", earlierWords: "delete the branch", words: "Please do not" });
  });

  it("is not claimed of an utterance from long before the earlier request's words", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Run the tests.", 19_000, 19_800));
    await r.router.onDelegation(delegation("d_1", 20_000));
    r.router.onInputTranscript(words("Email Sam.", 10_000, 10_800)); // transcribed nine seconds late
    await r.router.onDelegation(delegation("d_2", 21_000));
    expect(r.continued.size).toBe(0);
  });

  it("sends no note into the next call", async () => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Delete the draft", 1000, 1500));
    await r.router.onDelegation(delegation("d_1", 2000));
    r.router.onInputTranscript(words(" from yesterday", 1550, 1950));
    r.router.onVoiceEnded({ dropped: true });
    r.router.onVoiceStarted(START_MS + 3000, null);
    r.router.onInputTranscript(words("Hello", 100, 400));
    expect(r.timers.some((t) => t.ms === MISSING_WORDS_GRACE_MS && !t.cancelled)).toBe(false);
  });

  it.each([
    ["inside what the request was cut from", 2000, 1550],
    ["after the delegation, in the same sentence", 1500, 1600],
  ])("tells the voice model once, silently, that the agent lacks words that start %s", async (_where, offset, start) => {
    const r = rig(OFF);
    r.router.onInputTranscript(words("Delete the draft", 1000, 1500));
    await r.router.onDelegation(delegation("d_1", offset));
    await r.router.onDelegation(delegation("d_again", offset)); // a repeat in between changes nothing
    const before = r.voice.length;
    r.router.onInputTranscript(words(" from", start, start + 100));
    r.router.onInputTranscript(words(" yesterday", start + 100, start + 300));
    fire(r, MISSING_WORDS_GRACE_MS, 4000);
    r.router.onInputTranscript(words(" please", start + 300, start + 350));
    fire(r, MISSING_WORDS_GRACE_MS, 6000);
    const told = r.voice.slice(before);
    expect(told.map((v) => [v.kind, v.delegationId])).toEqual([["thinking", "d_1"]]);
    expect(told[0]?.content).toContain("does not have those words");
  });
});

/**
 * One binding can carry several calls: a dropped call reconnects to the same session. A request
 * belongs to the call it was spoken in.
 */
describe("a call that ends before its request is cut (bug: the next call's speech went into the old request)", () => {
  /** Call A delegates mid-turn and drops while the request still waits for its last words. */
  function droppedMidTurn(): { r: Rig; first: Promise<void> } {
    const r = rig({ quietMs: 400, capMs: 1500 });
    r.router.onInputTranscript(words("Run the tests", 1000, 1500));
    r.nowMs = START_MS + 1600;
    const first = r.router.onDelegation(delegation("d_a", 1600));
    return { r, first };
  }

  it("still hands the request over, with its own call's words", async () => {
    const { r, first } = droppedMidTurn();
    await microtasks();
    r.router.onVoiceEnded({ dropped: true });
    fire(r, 400, 2000);
    await first;
    expect(r.handed).toEqual([{ id: "d_a", words: "Run the tests" }]);
  });

  it("leaves the next call's speech to the next call's request, even when it arrives before the cut", async () => {
    const { r, first } = droppedMidTurn();
    await microtasks();
    r.router.onVoiceEnded({ dropped: true });
    // The next call starts at once and its user speaks within the turn gap, before the cut runs.
    r.router.onVoiceStarted(START_MS + 1700, null);
    r.router.onInputTranscript(words("Delete the branch", 100, 600));
    fire(r, 400, 2700);
    await first;
    r.nowMs = START_MS + 9_000;
    await r.router.onDelegation(delegation("d_b", 7_000));
    expect(r.handed).toEqual([{ id: "d_a", words: "Run the tests" }, { id: "d_b", words: "Delete the branch" }]);
    expect(r.continued.size).toBe(0);
  });

  it("says nothing about the old call's request on the next call", async () => {
    const { r, first } = droppedMidTurn();
    await microtasks();
    r.router.onVoiceEnded({ dropped: true });
    r.router.onVoiceStarted(START_MS + 1700, null);
    fire(r, 400, 2000);
    await first;
    r.router.onAgentEvent({ kind: "request.taken-up", requestId: "d_a" });
    expect(r.handed.map((h) => h.id)).toEqual(["d_a"]);
    expect(r.voice.filter((v) => v.delegationId === "d_a")).toEqual([]);
  });

  it("does not ask the next call to repeat words the old call never got transcribed", async () => {
    const r = rig({ quietMs: 400, capMs: 1500 });
    const first = r.router.onDelegation(delegation("d_a", 1600));
    await microtasks();
    r.router.onVoiceEnded({ dropped: true });
    r.router.onVoiceStarted(START_MS + 1700, null);
    fire(r, 1500, 3100);
    await first;
    expect(r.handed).toEqual([]);
    expect(r.voice).toEqual([]);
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
    r.router.onSessionBound({ sameSession: false, previous: null });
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

describe("router shutdown", () => {
  it("cancels confirmation, settle and reply timers when the bridge closes (bug: stopped routers keep lapsing)", async () => {
    const r = rig({ quietMs: 100, capMs: 500 }, 7_000);
    r.router.onInputTranscript(words("first request", 0, 100));
    await r.router.onDelegation(delegation("first", 2000));
    r.router.acceptSay("Working on it.");
    const pending = r.router.onDelegation(delegation("second", 4000));
    await microtasks();
    const expectedTimers = [DEFAULT_DELIVERY_CONFIRM_MS, 500, 7_000].map((ms) => {
      const timer = r.timers.find((entry) => entry.ms === ms && !entry.cancelled);
      expect(timer).toBeDefined();
      return timer;
    });
    const before = { events: r.events.length, voice: r.voice.length, handed: r.handed.length, requests: r.router.requestsInFlight() };
    r.router.close();
    r.router.close();
    for (const timer of expectedTimers) expect(timer?.cancelled).toBe(true);
    expect(r.timers.every((timer) => timer.cancelled)).toBe(true);
    for (const timer of r.timers) timer.fn();
    await pending;
    expect(r.events).toHaveLength(before.events);
    expect(r.voice).toHaveLength(before.voice);
    expect(r.handed).toHaveLength(before.handed);
    expect(r.router.requestsInFlight()).toEqual(before.requests);
  });

  it("ignores every input after close", async () => {
    const r = rig();
    r.router.close();
    const before = { events: r.events.length, voice: r.voice.length, timers: r.timers.length };
    r.router.onInputTranscript(words("request", 0, 100));
    r.router.onOutputTranscript({ type: "session.output_transcript.delta", event_id: "out", delta: "hello", start_ms: 0, end_ms: 100 });
    await r.router.onDelegation(delegation("late", 200));
    r.router.onAgentEvent({ kind: "agent.changed", description: { platform: "claude-code", session: { id: "s_1", label: "test", cwd: null, reachable: false, activitySeen: true }, capabilities: { interrupt: false, permissionsByVoice: true } } });
    r.router.onVoiceStarted(START_MS, "name");
    r.router.onVoiceReady();
    r.router.onVoiceEnded();
    r.router.onSayWithoutCall();
    r.router.onSessionBound({ sameSession: true, previous: null });
    r.router.endConversation();
    r.router.acceptSay("hello");
    expect(r.events).toHaveLength(before.events);
    expect(r.voice).toHaveLength(before.voice);
    expect(r.timers).toHaveLength(before.timers);
    expect(r.handed).toHaveLength(0);
    expect(r.router.callUserName()).toBeNull();
    expect(r.router.requestsInFlight()).toEqual([]);
  });
});
