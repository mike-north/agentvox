/**
 * Unit tests for shell disposition notices: how long they may take to say, and how long a stop
 * or session end waits for attributed speech of them. Speech is paced on a fake clock with
 * realistic audio spans (about 150 spoken words a minute), so a notice takes real seconds to say.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 * @see https://github.com/mike-north/agentvox/issues/269
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettlementNotice } from "../../src/bridge/agent-adapter.js";
import type { LiveVoiceSession } from "../../src/openai/live-session.js";
import type { HeldReplyRecord } from "../../src/shell/held-reply-speech.js";
import {
  expectedSpeechMs,
  NOTICE_SPEECH_BUDGET_MS,
  NOTICE_START_ALLOWANCE_MS,
  NOTICE_WAIT_CAP_MS,
  reportShellNotice,
  shellDispositionNotice,
  type NoticeOutcome,
} from "../../src/shell/disposition.js";

type Handler = (event: unknown) => void;

/** A live session that records appends and lets the test play the voice model's events. */
function fakeSession() {
  const handlers = new Map<string, Set<Handler>>();
  const appends: { id: string; content: string; delegationId: string | null }[] = [];
  let writable = true;
  const session = {
    tryAppend(command: { content: string; delegationId: string | null }) {
      if (!writable) return null;
      const id = `append_${String(appends.length + 1)}`;
      appends.push({ id, content: command.content, delegationId: command.delegationId });
      return id;
    },
    on(name: string, handler: Handler) {
      const set = handlers.get(name) ?? new Set();
      set.add(handler);
      handlers.set(name, set);
    },
    off(name: string, handler: Handler) { handlers.get(name)?.delete(handler); },
  };
  const emit = (name: string, event: unknown) => { for (const handler of handlers.get(name) ?? []) handler(event); };
  return {
    session: session as unknown as LiveVoiceSession,
    appends,
    unwritable: () => { writable = false; },
    delegate: (id: string) => { emit("delegation", { delegation: { id, target: "client", type: "delegation" } }); },
    /**
     * Schedules `text` for append `id` to be spoken word by word: one delta every 400 ms, each
     * with a 400 ms audio span, from audio offset `atMs`. Words `from` to `to` are spoken,
     * starting now; the caller advances the clock. Returns how long the speech takes.
     */
    speak(id: string, text: string, atMs: number, from = 0, to = Infinity): number {
      const parts = text.split(" ").slice(from, to);
      for (const [index, word] of parts.entries()) {
        const start = atMs + index * 400;
        setTimeout(() => {
          emit("outputTranscript", { type: "session.output_transcript.delta", event_id: `ev_${id}_${String(from + index)}`,
            client_event_id: id, delta: `${word} `, start_ms: start, end_ms: start + 400 });
        }, index * 400);
      }
      return parts.length * 400;
    },
    /**
     * Delivers the whole transcript of `text` for append `id` at once, ahead of its playback: the
     * deltas carry 400 ms audio spans from offset `atMs`, as the model streams words before they
     * play.
     */
    burst(id: string, text: string, atMs: number): void {
      for (const [index, word] of text.split(" ").entries()) {
        emit("outputTranscript", { type: "session.output_transcript.delta", event_id: `ev_${id}_${String(index)}`,
          client_event_id: id, delta: `${word} `, start_ms: atMs + index * 400, end_ms: atMs + (index + 1) * 400 });
      }
    },
  };
}

function speechOf(content: string): string {
  return content.split("\n").slice(1).join(" ");
}

const SIX: SettlementNotice[] = [
  { kind: "handed-off", text: "The request about “Check the release” was handed to the host transport, but no further reply will be spoken." },
  ...["Inspect the build", "Review the docs", "Run the linter", "Summarize the logs", "Tidy the branch"].map((topic) =>
    ({ kind: "dropped" as const, text: `The request about “${topic}” was dropped from the queue.` })),
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: new Date("2026-12-04T12:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("shellDispositionNotice", () => {
  it("bug #269: a six-request stop notice fits the speaking budget by summarizing", () => {
    const itemized = [ "I can’t take any more requests.", ...SIX.map(({ text }) => text), "The bridge is stopping."].join(" ");
    expect(expectedSpeechMs(itemized)).toBeGreaterThan(NOTICE_SPEECH_BUDGET_MS);
    const notice = shellDispositionNotice(SIX, "stop");
    expect(notice.speech).toBe([
      "I can’t take any more requests.",
      "Requests dropped: 5.",
      "Requests handed to the host transport: 1.",
      "No further replies will be spoken for those requests.",
      "The bridge is stopping.",
    ].join("\n"));
    expect(expectedSpeechMs(notice.speech)).toBeLessThanOrEqual(NOTICE_SPEECH_BUDGET_MS);
  });

  it("lists each request when the list is short enough to say", () => {
    const notice = shellDispositionNotice(SIX.slice(0, 2), "stop");
    expect(notice.speech).toBe(["I can’t take any more requests.", SIX[0]?.text, SIX[1]?.text, "The bridge is stopping."].join("\n"));
  });
});

describe("reportShellNotice", () => {
  const STOP_NOTICE = shellDispositionNotice(SIX, "stop");

  async function settle(result: Promise<NoticeOutcome> | null): Promise<{ outcome: NoticeOutcome; at: number }> {
    if (result === null) throw new Error("expected the notice to be appended");
    const started = Date.now();
    let settled: NoticeOutcome | undefined;
    void result.then((outcome) => { settled = outcome; });
    while (settled === undefined && Date.now() - started <= NOTICE_WAIT_CAP_MS + 1_000) await vi.advanceTimersByTimeAsync(100);
    if (settled === undefined) throw new Error("the wait outlived its cap");
    return { outcome: settled, at: Date.now() - started };
  }

  it("bug #269: a paced notice that is still being spoken at twelve seconds is waited for and confirmed", async () => {
    const fake = fakeSession();
    const started = Date.now();
    const result = reportShellNotice(fake.session, STOP_NOTICE, true);
    const id = fake.appends[0]?.id ?? "";
    // The voice model starts after 4 s; the notice then takes about 10 s to say.
    await vi.advanceTimersByTimeAsync(4_000);
    await vi.advanceTimersByTimeAsync(fake.speak(id, speechOf(fake.appends[0]?.content ?? ""), 4_000));
    expect(Date.now() - started).toBeGreaterThan(NOTICE_START_ALLOWANCE_MS);
    const { outcome } = await settle(result);
    expect(outcome).toEqual({ confirmed: true, unconfirmed: { notice: false, refusals: 0 } });
  });

  it("gives up after the start allowance when no attributed speech begins", async () => {
    const fake = fakeSession();
    const { outcome, at } = await settle(reportShellNotice(fake.session, STOP_NOTICE, true));
    expect(outcome).toEqual({ confirmed: false, unconfirmed: { notice: true, refusals: 0 } });
    expect(at).toBeGreaterThanOrEqual(NOTICE_START_ALLOWANCE_MS);
    expect(at).toBeLessThan(NOTICE_START_ALLOWANCE_MS + 200);
  });

  it("stops waiting soon after speech stalls partway, rather than at the cap", async () => {
    const fake = fakeSession();
    const result = reportShellNotice(fake.session, STOP_NOTICE, true);
    fake.speak(fake.appends[0]?.id ?? "", speechOf(fake.appends[0]?.content ?? ""), 0, 0, 6);
    const { outcome, at } = await settle(result);
    expect(outcome.unconfirmed.notice).toBe(true);
    expect(at).toBeLessThan(NOTICE_WAIT_CAP_MS);
  });

  it("never waits past the cap, however long speech keeps flowing", async () => {
    const fake = fakeSession();
    const result = reportShellNotice(fake.session, STOP_NOTICE, true);
    // The model rambles: attributed speech that never completes the notice.
    fake.speak(fake.appends[0]?.id ?? "", Array.from({ length: 200 }, () => "um").join(" "), 0);
    const { outcome, at } = await settle(result);
    expect(outcome.unconfirmed.notice).toBe(true);
    expect(at).toBeGreaterThanOrEqual(NOTICE_WAIT_CAP_MS);
    expect(at).toBeLessThanOrEqual(NOTICE_WAIT_CAP_MS + 100);
  });

  it("bug: a stop that waited for the call to take speech gets a further full cap for its notice", async () => {
    const fake = fakeSession();
    // The stop spent twelve seconds waiting for a refusing call before the notice could go in.
    const waitStartedAt = Date.now() - 12_000;
    const result = reportShellNotice(fake.session, STOP_NOTICE, true, waitStartedAt);
    fake.speak(fake.appends[0]?.id ?? "", Array.from({ length: 200 }, () => "um").join(" "), 0);
    await settle(result);
    // One cap covers both waits: thirty seconds from when the stop began waiting for speech.
    expect(Date.now() - waitStartedAt).toBeGreaterThanOrEqual(NOTICE_WAIT_CAP_MS);
    expect(Date.now() - waitStartedAt).toBeLessThanOrEqual(NOTICE_WAIT_CAP_MS + 100);
  });

  it("bug: a notice whose playout the shared cap cuts off is reported as confirmed", async () => {
    const fake = fakeSession();
    const waitStartedAt = Date.now() - 12_000;
    const result = reportShellNotice(fake.session, STOP_NOTICE, true, waitStartedAt);
    const content = speechOf(fake.appends[0]?.content ?? "");
    const id = fake.appends[0]?.id ?? "";
    // Speech starts at once; the rest of the transcript arrives two seconds before the cap, ahead
    // of audio that plays on well past it.
    fake.speak(id, content, 0, 0, 1);
    await vi.advanceTimersByTimeAsync(NOTICE_WAIT_CAP_MS - 12_000 - 2_000);
    fake.burst(id, content, NOTICE_WAIT_CAP_MS - 12_000 - 2_000);
    const { outcome } = await settle(result);
    expect(outcome).toEqual({ confirmed: false, unconfirmed: { notice: true, refusals: 0 } });
    expect(Date.now() - waitStartedAt).toBeLessThanOrEqual(NOTICE_WAIT_CAP_MS + 100);
  });

  it("bug #269: a request refused just before the start allowance runs out still gets time to be refused aloud", async () => {
    const fake = fakeSession();
    const started = Date.now();
    const result = reportShellNotice(fake.session, STOP_NOTICE, true);
    const id = fake.appends[0]?.id ?? "";
    const speech = speechOf(fake.appends[0]?.content ?? "");
    // The notice starts after 3 s and is still being spoken when a request arrives at 11.9 s.
    await vi.advanceTimersByTimeAsync(3_000);
    const first = Math.floor((NOTICE_START_ALLOWANCE_MS - 100 - 3_000) / 400);
    await vi.advanceTimersByTimeAsync(fake.speak(id, speech, 3_000, 0, first));
    await vi.advanceTimersByTimeAsync(started + NOTICE_START_ALLOWANCE_MS - 100 - Date.now());
    fake.delegate("d_late");
    const refusal = fake.appends[1];
    expect(refusal).toMatchObject({ delegationId: "d_late" });
    await vi.advanceTimersByTimeAsync(fake.speak(id, speech, 3_000 + first * 400, first));
    await vi.advanceTimersByTimeAsync(fake.speak(refusal?.id ?? "", speechOf(refusal?.content ?? ""), 15_000));
    const { outcome } = await settle(result);
    expect(outcome).toEqual({ confirmed: true, unconfirmed: { notice: false, refusals: 0 } });
  });

  it("reports a refusal near the cap that is never heard", async () => {
    const fake = fakeSession();
    const started = Date.now();
    const result = reportShellNotice(fake.session, STOP_NOTICE, true);
    fake.speak(fake.appends[0]?.id ?? "", Array.from({ length: 200 }, () => "um").join(" "), 0);
    await vi.advanceTimersByTimeAsync(NOTICE_WAIT_CAP_MS - 1_000);
    fake.delegate("d_too_late");
    expect(fake.appends[1]).toMatchObject({ delegationId: "d_too_late" });
    const { outcome } = await settle(result);
    expect(outcome).toEqual({ confirmed: false, unconfirmed: { notice: true, refusals: 1 } });
    expect(Date.now() - started).toBeLessThanOrEqual(NOTICE_WAIT_CAP_MS + 100);
  });

  it("counts a refusal that cannot be appended as unheard", async () => {
    const fake = fakeSession();
    const result = reportShellNotice(fake.session, STOP_NOTICE, true);
    await vi.advanceTimersByTimeAsync(fake.speak(fake.appends[0]?.id ?? "", speechOf(fake.appends[0]?.content ?? ""), 0));
    fake.unwritable();
    fake.delegate("d_unwritable");
    const { outcome } = await settle(result);
    expect(outcome).toEqual({ confirmed: false, unconfirmed: { notice: false, refusals: 1 } });
  });

  it("does not call a notice that was said and played unheard because a later refusal was not", async () => {
    const fake = fakeSession();
    const result = reportShellNotice(fake.session, STOP_NOTICE, true);
    const id = fake.appends[0]?.id ?? "";
    const speech = speechOf(fake.appends[0]?.content ?? "");
    fake.speak(id, speech, 0);
    await vi.advanceTimersByTimeAsync(1_000);
    fake.delegate("d_never_refused");
    const { outcome } = await settle(result);
    expect(outcome).toEqual({ confirmed: false, unconfirmed: { notice: false, refusals: 1 } });
  });

  describe("held replies of a stop (issue #321)", () => {
    const TEXT = "The parser is fixed and all forty tests pass.";
    const REPLY = { appendId: "held_1", text: TEXT, askedWith: "Fix the parser" };
    const record = (over: Partial<HeldReplyRecord> = {}): HeldReplyRecord => ({ appended: [REPLY], heard: [], unsent: 0, ...over });
    const sayNotice = (fake: ReturnType<typeof fakeSession>, atMs: number) =>
      fake.speak(fake.appends[0]?.id ?? "", speechOf(fake.appends[0]?.content ?? ""), atMs);

    it("waits for a reply spoken after the notice, to the end of its telling", async () => {
      const fake = fakeSession();
      const started = Date.now();
      const result = reportShellNotice(fake.session, STOP_NOTICE, true, undefined, record());
      const noticeMs = sayNotice(fake, 0);
      await vi.advanceTimersByTimeAsync(noticeMs);
      const replyMs = fake.speak("held_1", TEXT, noticeMs);
      const { outcome } = await settle(result);
      expect(outcome).toEqual({ confirmed: true, unconfirmed: { notice: false, refusals: 0 } });
      expect(Date.now() - started).toBeGreaterThanOrEqual(noticeMs + replyMs);
    });

    it("gives the notice its start allowance from the end of the reply said before it", async () => {
      const fake = fakeSession();
      const started = Date.now();
      const result = reportShellNotice(fake.session, STOP_NOTICE, true, undefined, record());
      await vi.advanceTimersByTimeAsync(8_000);
      await vi.advanceTimersByTimeAsync(fake.speak("held_1", TEXT, 8_000));
      await vi.advanceTimersByTimeAsync(4_000);
      expect(Date.now() - started).toBeGreaterThan(NOTICE_START_ALLOWANCE_MS);
      sayNotice(fake, 16_000);
      expect((await settle(result)).outcome).toEqual({ confirmed: true, unconfirmed: { notice: false, refusals: 0 } });
    });

    it("never waits for a reply past the cap", async () => {
      const fake = fakeSession();
      const result = reportShellNotice(fake.session, STOP_NOTICE, true, undefined, record());
      fake.speak("held_1", Array.from({ length: 200 }, () => "um").join(" "), 0);
      const { outcome, at } = await settle(result);
      expect(outcome).toEqual({ confirmed: false, unconfirmed: { notice: true, refusals: 0, replies: 1 } });
      expect(at).toBeLessThanOrEqual(NOTICE_WAIT_CAP_MS + 100);
    });

    it("counts replies never handed to the call, and one the transport gave no id", async () => {
      const fake = fakeSession();
      const result = reportShellNotice(fake.session, STOP_NOTICE, true, undefined, record({ appended: [{ ...REPLY, appendId: null }], unsent: 2 }));
      sayNotice(fake, 0);
      expect((await settle(result)).outcome).toEqual({ confirmed: false, unconfirmed: { notice: false, refusals: 0, replies: 3 } });
    });

    it("credits a reply already heard when the notice cannot be appended", async () => {
      const fake = fakeSession();
      fake.unwritable();
      const heard = [{ at: Date.now() - 5_000, event: { type: "session.output_transcript.delta", event_id: "ev_1", client_event_id: "held_1", delta: TEXT, start_ms: 0, end_ms: 2_000 } as const }];
      const { outcome } = await settle(reportShellNotice(fake.session, STOP_NOTICE, true, undefined, record({ heard })));
      expect(outcome).toEqual({ confirmed: false, unconfirmed: { notice: true, refusals: 0 } });
    });
  });
});
