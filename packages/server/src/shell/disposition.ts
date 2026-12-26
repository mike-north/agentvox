/**
 * Builds bounded notices for retired shell requests and observes their attributed speech, along
 * with that of the held replies a stop speaks before its notice.
 * Transcript evidence can confirm what the model said. Playback is estimated from the audio span.
 *
 * A notice is bounded twice: by the append's token limit and by how long it takes to say. The
 * wait for it is bounded too. Attributed speech must begin within a start allowance; once it is
 * flowing the wait follows it, so a notice being spoken is not cut off by a fixed deadline, but
 * never past {@link NOTICE_WAIT_CAP_MS} from the first append, or from the start of a stop's wait
 * for the call to take speech. Whatever is not confirmed when the
 * wait ends is reported, so a stop can say what the caller may not have heard.
 */
import { SAY_TOKEN_LIMIT, type StopUnconfirmedSpeech } from "@agtvox/contracts";
import type { SettlementNotice } from "../bridge/agent-adapter.js";
import type { LiveSessionEvents, LiveVoiceSession } from "../openai/live-session.js";
import { saysReply, type HeldReplyRecord } from "./held-reply-speech.js";

/**
 * A conservative speaking rate for the voice model reading a notice aloud (about 150 words a
 * minute), used to estimate how long a notice takes to say.
 */
const WORDS_PER_SECOND = 2.5;
/** The most expected speech an itemized notice may take; a longer list is summarized by count. */
export const NOTICE_SPEECH_BUDGET_MS = 20_000;
/** How long attributed speech of a newly appended notice, refusal or held reply may take to begin. */
export const NOTICE_START_ALLOWANCE_MS = 12_000;
/**
 * The longest a notice, its late refusals and a stop's held replies are waited for, from the first append. A graceful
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
/** A timer can fire this much before the wall clock reaches the time it was set for. */
const TIMER_EARLY_MS = 5;
/** How much of an attempt's latest transcript is kept to match against. */
const TRANSCRIPT_LIMIT = 2048;

/** The expected time to say `text` aloud. */
export function expectedSpeechMs(text: string): number {
  const count = words(text).split(" ").filter((word) => word !== "").length;
  return Math.ceil((count / WORDS_PER_SECOND) * 1000);
}

/**
 * What became of a notice and of the refusals and held replies observed with it. In
 * `unconfirmed`, `notice` is true when the notice itself was not confirmed by attributed speech
 * (including when it could not be appended); `refusals` counts late requests whose refusal was
 * not confirmed; `replies`, present only above zero, counts held replies a stop could not confirm
 * or never handed to the call.
 */
export interface NoticeOutcome {
  readonly confirmed: boolean;
  readonly unconfirmed: Readonly<StopUnconfirmedSpeech>;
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
 * Returns null when the notice cannot be appended at all.
 *
 * While `stopping`, a client delegation that arrives during the wait is refused aloud under the
 * same wait: its refusal gets its own start allowance and speaking time, but never extends the
 * wait past the cap, and one not confirmed by then is counted in the outcome. The cap runs from
 * `waitStartedAt` when given, so a caller that already waited for the call to take speech spends
 * that time from the same budget; otherwise it runs from the append. `held` is what the stop has
 * observed so far of the held replies it spoke: they are waited for with the notice, by
 * {@link saysReply} rather than word for word, and never appended again. A stop whose notice
 * cannot be appended does not wait, and reports what was observed by then.
 */
export function reportShellNotice(session: LiveVoiceSession, notice: Notice): Promise<NoticeOutcome> | null;
export function reportShellNotice(session: LiveVoiceSession, notice: Notice, stopping: true, waitStartedAt?: number, held?: HeldReplyRecord): Promise<NoticeOutcome>;
export function reportShellNotice(session: LiveVoiceSession, notice: Notice, stopping = false, waitStartedAt?: number, held?: HeldReplyRecord): Promise<NoticeOutcome> | null {
  function append(message: Notice): string | null {
    return session.tryAppend({ kind: "commentary", delegationId: message.delegationId, content: appendContent(message.speech) });
  }
  const initial = append(notice);
  if (initial === null && !stopping) return null;
  const startedAt = Date.now();
  const cap = (waitStartedAt ?? startedAt) + NOTICE_WAIT_CAP_MS;
  return new Promise((resolve) => {
    interface Attempt {
      readonly kind: "notice" | "refusal" | "reply";
      /** Whether attributed speech so far says it. */
      readonly saidIn: (transcript: string) => boolean;
      readonly expectedWords: number;
      /** Quiet needed after its last audio before it counts as heard. */
      readonly quietMs: number;
      transcript: string;
      /** Wall-clock time at which this attempt's audio offset `anchorMs` was heard, once any was. */
      anchor: { readonly at: number; readonly ms: number } | null;
      said: boolean;
      /** When its audio so far, and the quiet after it, are estimated to be over. */
      playedAt: number;
    }
    const attempt = (kind: Attempt["kind"], text: string, saidIn: Attempt["saidIn"], quietMs = PLAYOUT_MS): Attempt =>
      ({ kind, saidIn, expectedWords: words(text).split(" ").length, quietMs, transcript: "", anchor: null, said: false, playedAt: 0 });
    /** A notice or refusal the model was told to read as written: its dispositions, in order. */
    const verbatim = (kind: "notice" | "refusal", { speech }: Notice): Attempt => {
      const expected = ` ${words(speech)} `;
      return attempt(kind, speech, (transcript) => ` ${words(transcript)} `.includes(expected));
    };
    const attempts = new Map<string, Attempt>();
    let repliesUnsent = held?.unsent ?? 0;
    for (const reply of held?.appended ?? []) {
      // A paraphrase has no known last word, so a pause marks the end of the model's telling.
      if (reply.appendId === null) repliesUnsent += 1;
      else attempts.set(reply.appendId, attempt("reply", reply.text, (transcript) => saysReply(reply, transcript), DELTA_GAP_MS));
    }
    if (initial !== null) attempts.set(initial, verbatim("notice", notice));
    let refusalsUnsent = 0;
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
      deadline = setTimeout(finish, Math.max(0, deadlineAt - Date.now()));
    }
    function finish(): void {
      clearTimeout(deadline);
      clearTimeout(playout);
      session.off("outputTranscript", output);
      session.off("closed", finish);
      session.off("disconnected", finish);
      if (stopping) session.off("delegation", late);
      const now = Date.now() + TIMER_EARLY_MS;
      // Speech cut off before its estimated playout ended was not heard either.
      const unheard = [...attempts.values()].filter(({ said, playedAt }) => !said || playedAt > now);
      const count = (kind: Attempt["kind"]): number => unheard.filter((each) => each.kind === kind).length;
      const replies = repliesUnsent + count("reply");
      const unconfirmed = {
        notice: initial === null || count("notice") > 0,
        refusals: refusalsUnsent + count("refusal"),
        ...(replies > 0 ? { replies } : {}),
      };
      resolve({ confirmed: !unconfirmed.notice && unconfirmed.refusals === 0 && replies === 0, unconfirmed });
    }
    function late(event: LiveSessionEvents["delegation"][0]): void {
      if (event.delegation.target !== "client") return;
      const refusal = shellRefusal(event.delegation.id, "stop");
      const id = append(refusal);
      if (id === null) {
        refusalsUnsent += 1;
        return;
      }
      clearTimeout(playout);
      attempts.set(id, verbatim("refusal", refusal));
      extend(Date.now() + NOTICE_START_ALLOWANCE_MS + expectedSpeechMs(refusal.speech) * SPEECH_SLACK);
    }
    function output(event: LiveSessionEvents["outputTranscript"][0]): void { observe(event, Date.now()); }
    function observe(event: LiveSessionEvents["outputTranscript"][0], now: number): void {
      if (event.client_event_id === undefined || event.end_ms <= event.start_ms) return;
      const current = attempts.get(event.client_event_id);
      // A notice is over once all its words are said. A reply can go on past the words that
      // confirm it, and what follows can also take them back ("… is ready?").
      if (current === undefined || (current.said && current.kind !== "reply")) return;
      // Deltas can arrive ahead of playback: place this audio on the wall clock relative to the
      // first audio heard for the same attempt, and never earlier than its own span from now.
      current.anchor ??= { at: now, ms: event.start_ms };
      audioUntil = Math.max(audioUntil, now + event.end_ms - event.start_ms,
        current.anchor.at + event.end_ms - current.anchor.ms);
      current.playedAt = audioUntil + current.quietMs;
      current.transcript = (current.transcript + event.delta).slice(-TRANSCRIPT_LIMIT);
      current.said = current.saidIn(current.transcript);
      clearTimeout(playout);
      if (current.said) {
        if ([...attempts.values()].every(({ said }) => said)) {
          const playedAt = Math.max(...[...attempts.values()].map((each) => each.playedAt));
          playout = setTimeout(finish, Math.max(0, playedAt - Date.now()));
          // Playout is part of the wait, so it is bounded by the cap too.
          extend(playedAt);
        } else if (current.kind === "reply") {
          // What was appended after a reply cannot begin until the model has finished it.
          extend(audioUntil + NOTICE_START_ALLOWANCE_MS);
        }
        return;
      }
      // Speech in progress: give what is left of it time to be said and played.
      const heard = words(current.transcript).split(" ").length;
      const left = Math.max(0, current.expectedWords - heard) / WORDS_PER_SECOND * 1000 * SPEECH_SLACK;
      extend(Math.max(audioUntil, now) + left + DELTA_GAP_MS + PLAYOUT_MS);
    }
    extend(startedAt + NOTICE_START_ALLOWANCE_MS);
    for (const { event, at } of held?.heard ?? []) observe(event, at);
    if (initial === null) {
      finish();
      return;
    }
    session.on("outputTranscript", output);
    session.on("closed", finish);
    session.on("disconnected", finish);
    if (stopping) session.on("delegation", late);
  });
}
