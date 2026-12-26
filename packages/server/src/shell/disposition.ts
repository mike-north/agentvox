/**
 * Builds bounded notices for retired shell requests and observes their attributed speech.
 * Transcript evidence can confirm what the model said. Playback is estimated from the audio span.
 *
 * A notice is bounded twice: by the append's token limit and by how long it takes to say. The
 * wait for it is bounded too. Attributed speech must begin within a start allowance; once it is
 * flowing the wait follows it, so a notice being spoken is not cut off by a fixed deadline, but
 * never past {@link NOTICE_WAIT_CAP_MS} from the first append, or from the start of a stop's wait
 * for the call to take speech. Whatever is not confirmed when the
 * wait ends is reported, so a stop can say what the caller may not have heard.
 */
import { SAY_TOKEN_LIMIT } from "@agtvox/contracts";
import type { SettlementNotice } from "../bridge/agent-adapter.js";
import type { LiveSessionEvents, LiveVoiceSession } from "../openai/live-session.js";

/**
 * A conservative speaking rate for the voice model reading a notice aloud (about 150 words a
 * minute), used to estimate how long a notice takes to say.
 */
const WORDS_PER_SECOND = 2.5;
/** The most expected speech an itemized notice may take; a longer list is summarized by count. */
export const NOTICE_SPEECH_BUDGET_MS = 20_000;
/** How long attributed speech of a newly appended notice or refusal may take to begin. */
export const NOTICE_START_ALLOWANCE_MS = 12_000;
/**
 * The longest a notice and its late refusals are waited for, from the first append. A graceful
 * stop counts it from when it began waiting for the call to take speech, so this is all a stop may
 * add to its latency for speech. A notice appended at once has room for a full
 * {@link NOTICE_SPEECH_BUDGET_MS} of speech that began late; one that first waited for a refusing
 * call may not, and is then reported unconfirmed rather than cut off unremarked.
 */
export const NOTICE_WAIT_CAP_MS = 30_000;
/** Allowance for the speaking rate being slower than estimated, and for pauses between deltas. */
const SPEECH_SLACK = 1.5;
const DELTA_GAP_MS = 2_000;
/** Allowance after the last attributed audio for it to reach the listener. */
const PLAYOUT_MS = 300;

/** The expected time to say `text` aloud. */
export function expectedSpeechMs(text: string): number {
  const count = words(text).split(" ").filter((word) => word !== "").length;
  return Math.ceil((count / WORDS_PER_SECOND) * 1000);
}

/**
 * What became of a notice and the refusals observed with it. `notice` is true when the notice
 * itself was not confirmed by attributed speech (including when it could not be appended);
 * `refusals` counts late requests whose refusal was not confirmed.
 */
export interface NoticeOutcome {
  readonly confirmed: boolean;
  readonly unconfirmed: { readonly notice: boolean; readonly refusals: number };
}

type Settlement = "end" | "stop";
interface Notice {
  readonly speech: string;
  readonly delegationId: string | null;
}

const STOP_OPENING = "I can’t take any more requests.";
const STOP_CLOSING = "The bridge is stopping.";
const END_OPENING = "The shell session ended. This call remains open, but I can’t take any more requests.";
const INSTRUCTION = "Do not delegate or promise more agent work. Speak this whole notice aloud exactly as written.\n";

function appendContent(speech: string): string {
  return INSTRUCTION + speech;
}

/**
 * The closing notice for retired shell requests. It lists each request when that fits both the
 * append's token limit and {@link NOTICE_SPEECH_BUDGET_MS} of expected speech; otherwise it
 * gives the count of each disposition that occurred, so a long queue never outlasts the time a
 * stop waits for it to be spoken.
 */
export function shellDispositionNotice(notices: readonly SettlementNotice[], reason: Settlement): Notice {
  const opening = reason === "stop" ? STOP_OPENING : END_OPENING;
  const closing = reason === "stop" ? [STOP_CLOSING] : [];
  const detail = [opening, ...notices.map(({ text }) => text), ...closing].join("\n");
  // Each token consumes at least one UTF-8 byte, so the byte count bounds the token count.
  if (Buffer.byteLength(appendContent(detail)) < SAY_TOKEN_LIMIT && expectedSpeechMs(detail) <= NOTICE_SPEECH_BUDGET_MS) {
    return { speech: detail, delegationId: null };
  }
  const counts = { dropped: 0, uncertain: 0, "handed-off": 0 };
  for (const { kind } of notices) counts[kind] += 1;
  // A zero count tells the caller nothing, so only dispositions that occurred are spoken; the
  // three stay distinct by their wording.
  const lines: [number, string][] = [
    [counts.dropped, "Requests dropped"],
    [counts.uncertain, "Requests with unconfirmed receipt"],
    [counts["handed-off"], "Requests handed to the host transport"],
  ];
  const summary = [
    opening,
    ...lines.filter(([count]) => count > 0).map(([count, label]) => `${label}: ${String(count)}.`),
    "No further replies will be spoken for those requests.",
    ...closing,
  ];
  return { speech: summary.join("\n"), delegationId: null };
}

export function shellRefusal(delegationId: string, reason: Settlement): Notice {
  const why = reason === "stop" ? "the bridge is stopping" : "the shell session ended";
  return { speech: `I can’t take that request because ${why}.`, delegationId };
}

function words(text: string): string {
  return text.toLowerCase().replace(/['’]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/**
 * Appends `notice` and waits for attributed speech of it, then for its estimated playout.
 * Returns null when the notice cannot be appended at all. While `stopping`, a client delegation
 * that arrives during the wait is refused aloud under the same wait: its refusal gets its own
 * start allowance and speaking time, but never extends the wait past the cap, and one not
 * confirmed by then is counted in the outcome. The cap runs from `waitStartedAt` when given, so
 * a caller that already waited for the call to take speech spends that time from the same budget;
 * otherwise it runs from the append.
 */
export function reportShellNotice(session: LiveVoiceSession, notice: Notice, stopping = false, waitStartedAt?: number): Promise<NoticeOutcome> | null {
  function append(message: Notice): string | null {
    return session.tryAppend({ kind: "commentary", delegationId: message.delegationId, content: appendContent(message.speech) });
  }
  const initial = append(notice);
  if (initial === null) return null;
  const startedAt = Date.now();
  const cap = (waitStartedAt ?? startedAt) + NOTICE_WAIT_CAP_MS;
  return new Promise((resolve) => {
    interface Attempt {
      readonly expected: string;
      readonly expectedWords: number;
      readonly refusal: boolean;
      transcript: string;
      /** Wall-clock time at which this attempt's audio offset `anchorMs` was heard, once any was. */
      anchor: { readonly at: number; readonly ms: number } | null;
    }
    const attempt = (message: Notice, refusal: boolean): Attempt => {
      const expected = words(message.speech);
      return { expected, expectedWords: expected.split(" ").length, refusal, transcript: "", anchor: null };
    };
    const pending = new Map([[initial, attempt(notice, false)]]);
    /** Attempts whose words were all said, whose audio is still estimated to be playing. */
    const playing: Attempt[] = [];
    let unappended = 0;
    let playout: ReturnType<typeof setTimeout> | undefined;
    let audioUntil = 0;
    let deadlineAt = 0;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    /** Moves the wait's end to `at` if that is later, and never past the cap. */
    function extend(at: number): void {
      const next = Math.min(cap, at);
      if (next <= deadlineAt) return;
      deadlineAt = next;
      clearTimeout(deadline);
      deadline = setTimeout(expired, Math.max(0, deadlineAt - Date.now()));
    }
    function finish(): void {
      clearTimeout(deadline);
      clearTimeout(playout);
      session.off("outputTranscript", output);
      session.off("closed", expired);
      session.off("disconnected", expired);
      if (stopping) session.off("delegation", late);
      // Speech cut off before its estimated playout ended was not heard either.
      const remaining = [...pending.values(), ...playing];
      const unconfirmed = {
        notice: remaining.some(({ refusal }) => !refusal),
        refusals: unappended + remaining.filter(({ refusal }) => refusal).length,
      };
      resolve({ confirmed: !unconfirmed.notice && unconfirmed.refusals === 0, unconfirmed });
    }
    function expired(): void { finish(); }
    function late(event: LiveSessionEvents["delegation"][0]): void {
      if (event.delegation.target !== "client") return;
      const refusal = shellRefusal(event.delegation.id, "stop");
      const id = append(refusal);
      if (id === null) {
        unappended += 1;
        return;
      }
      clearTimeout(playout);
      pending.set(id, attempt(refusal, true));
      extend(Date.now() + NOTICE_START_ALLOWANCE_MS + expectedSpeechMs(refusal.speech) * SPEECH_SLACK);
    }
    function output(event: LiveSessionEvents["outputTranscript"][0]): void {
      if (event.client_event_id === undefined || event.end_ms <= event.start_ms) return;
      const current = pending.get(event.client_event_id);
      if (current === undefined) return;
      const now = Date.now();
      // Deltas can arrive ahead of playback: place this audio on the wall clock relative to the
      // first audio heard for the same attempt, and never earlier than its own span from now.
      current.anchor ??= { at: now, ms: event.start_ms };
      audioUntil = Math.max(audioUntil, now + event.end_ms - event.start_ms,
        current.anchor.at + event.end_ms - current.anchor.ms);
      current.transcript = (current.transcript + event.delta).slice(-2048);
      // Match the dispositions themselves, in order, in attributed audio and across deltas.
      if ((` ${words(current.transcript)} `).includes(` ${current.expected} `)) {
        pending.delete(event.client_event_id);
        playing.push(current);
        if (pending.size === 0) {
          playout = setTimeout(() => { playing.length = 0; finish(); }, Math.max(0, audioUntil - now) + PLAYOUT_MS);
          // Playout is part of the wait, so it is bounded by the cap too.
          extend(audioUntil + PLAYOUT_MS);
        }
        return;
      }
      // Speech in progress: give what is left of it time to be said and played.
      const heard = words(current.transcript).split(" ").length;
      const left = Math.max(0, current.expectedWords - heard) / WORDS_PER_SECOND * 1000 * SPEECH_SLACK;
      extend(Math.max(audioUntil, now) + left + DELTA_GAP_MS + PLAYOUT_MS);
    }
    extend(startedAt + NOTICE_START_ALLOWANCE_MS);
    session.on("outputTranscript", output);
    session.on("closed", expired);
    session.on("disconnected", expired);
    if (stopping) session.on("delegation", late);
  });
}
