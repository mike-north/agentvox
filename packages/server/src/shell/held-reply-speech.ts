/**
 * Watches a stopping bridge's call for speech of the held shell replies it is given, from the
 * start of the stop's wait for speech until the closing notice takes over the observation
 * (`disposition.ts`), and decides whether such speech says a reply.
 *
 * Only speech the voice model attributes to a reply's own append is looked at. Nothing here reads
 * the rest of the transcript, acts on a trigger phrase, or offers a reply again: during a stop an
 * unconfirmed reply is only reported.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { contentStems, wordStems, wordTokens } from "../core/content-words.js";
import { ReplyTracker, asks } from "../core/reply-tracker.js";
import { SentenceSplitter } from "../core/triggers.js";
import type { LiveSessionEvents, LiveVoiceSession } from "../openai/live-session.js";

/** A held reply handed to the call during a stop. */
export interface HeldReplyAppend {
  /** The append's `event_id`, which speech of it is attributed to; null when the transport gave none. */
  readonly appendId: string | null;
  readonly text: string;
  /** The user's words of the request it answers, "" when unknown. */
  readonly askedWith: string;
}

/** Transcript attributed to a held reply, and when it arrived (wall clock). */
export interface HeldReplyTranscript {
  readonly event: LiveSessionEvents["outputTranscript"][0];
  readonly at: number;
}

/** What a stop observed of its held replies before its closing notice was appended. */
export interface HeldReplyRecord {
  readonly appended: readonly HeldReplyAppend[];
  readonly heard: readonly HeldReplyTranscript[];
  /** Replies the stop still owed the call and never managed to hand to it. */
  readonly unsent: number;
}

/** Collects {@link HeldReplyRecord} for one stop. */
export class HeldReplyWatch {
  readonly #appended: HeldReplyAppend[] = [];
  readonly #heard: HeldReplyTranscript[] = [];
  readonly #session: LiveVoiceSession;
  readonly #owed: number;

  /** `owed` is how many replies the call is owed as the stop begins. */
  constructor(session: LiveVoiceSession, owed: number) {
    this.#session = session;
    this.#owed = owed;
    session.on("outputTranscript", this.#listen);
  }

  /** A held reply was handed to the call. */
  appended(reply: HeldReplyAppend): void {
    this.#appended.push(reply);
  }

  /** Stops watching and returns what was observed; the caller observes the session from here on. */
  finish(): HeldReplyRecord {
    this.#session.off("outputTranscript", this.#listen);
    return { appended: this.#appended, heard: this.#heard, unsent: Math.max(0, this.#owed - this.#appended.length) };
  }

  readonly #listen = (event: HeldReplyTranscript["event"]): void => {
    if (event.client_event_id === undefined) return;
    if (this.#appended.some(({ appendId }) => appendId === event.client_event_id)) this.#heard.push({ event, at: Date.now() });
  };
}

/**
 * Whether `transcript`, all of it attributed to the append of `reply`, says the reply. The model
 * paraphrases replies, so this is the verdict {@link ReplyTracker} gives a reply once the model
 * goes quiet, not the exact words a closing notice is held to: enough of the reply's own content
 * words in statements, with no reversed negation. A backchannel, a lead-in or the user's question
 * said back does not count, unless the transcript is the reply word for word ("Yes."): attribution
 * then shows it is the reply and no backchannel.
 *
 * The tracker cannot recognise a reply made only of the user's words ("The build passed." to "did
 * the build pass?"), since unattributed speech of them could be anything. Attribution settles
 * that here, so such a reply is matched on those words.
 */
export function saysReply(reply: Pick<HeldReplyAppend, "text" | "askedWith">, transcript: string): boolean {
  const said = wordTokens(transcript).join(" ");
  if (said !== "" && said === wordTokens(reply.text).join(" ") && asks(transcript) === asks(reply.text)) return true;
  const asked = wordStems(reply.askedWith);
  const onlyUsersWords = [...contentStems(reply.text)].every((word) => asked.has(word));
  let voiced = false;
  let goQuiet = (): void => undefined;
  const tracker = new ReplyTracker({
    now: () => 0,
    setTimer: (fn) => {
      goQuiet = fn;
      return () => undefined;
    },
    onVerdict: (verdict) => { voiced = verdict.kind === "voiced"; },
  });
  tracker.offer({ requestId: null, text: reply.text, reoffer: false, staleSince: null, askedWith: onlyUsersWords ? "" : reply.askedWith, quotedSince: "" });
  const splitter = new SentenceSplitter();
  const sentences = splitter.pushStamped(transcript, 0);
  const tail = splitter.flushStamped();
  if (tail !== null) sentences.push(tail);
  for (const sentence of sentences) tracker.voiceSaid({ ...sentence, startMs: 0, endMs: 0 });
  goQuiet();
  return voiced;
}
