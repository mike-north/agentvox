/**
 * Following each reply from `say` until the voice model visibly speaks it.
 *
 * GPT-Live gives no signal that a commentary was spoken, deferred or dropped:
 * `session.commentary.appended` "acknowledges the added commentary without guaranteeing exact
 * wording or completed audio playback", and the model paraphrases. The only evidence is what the
 * model then says, which the router sees sentence by sentence. A reply that reaches the model while
 * the user is talking may be held and spoken seconds later, or never (both are in the
 * 2026-11-10 call log). So each offered reply stays pending until the sentences the model speaks
 * after it carry enough of its words (voiced), until a newer reply for the same request replaces
 * it (superseded), or until the conversation has been quiet for a window without that
 * (unheard).
 *
 * What counts as the model saying a reply: the words it shares with the reply, gathered across
 * the sentences of one stretch of the model's speech, since the model may split one reply over
 * several short sentences. The stretch ends when the user speaks or the model falls silent for
 * longer than the turn gap; words heard before that are forgotten, so unrelated talk spread over
 * a conversation never adds up to the reply. Only text that reached the bridge after the reply
 * was offered can carry it: a lead-in or a question the model had already said adds nothing, while
 * a reply folded into a sentence the model had begun ("Okay, so … the parser is fixed") still
 * counts from the words that came after. Arrival is judged on the tracker's own clock, never by
 * comparing the call's timeline with it.
 *
 * Words the user supplied (in the request, in the words a stale reply was framed with, or since the
 * offer) never count towards the match: the model saying them back ("So you want me to merge
 * it?") is restating the question, not saying the reply. A reply is compared on its own content
 * words, the ones the user did not supply, needing three of them or all it has when it has fewer;
 * function words ("is", "and", "the") never decide a match, since any restatement is full of them.
 * Only a reply with no content words of its own ("Yes, it is.") is compared on its function words.
 * A reply made only of the user's words ("Merged." for "merge it") therefore cannot be recognised,
 * and is judged unheard: re-offered, so heard twice at worst.
 *
 * A backchannel ("Mm-hmm.") never counts, and neither does a question unless the reply asks one:
 * the model asking "So you want the tests passing, is that right?" is checking the request, not
 * telling the user the result, even when it shares the result's words.
 *
 * Responsible for the pending replies, the match and the verdicts. Not responsible for what a
 * verdict leads to (the router re-offers or records it) or for wording anything the
 * model is sent.
 *
 * Invariants: every offered reply gets exactly one verdict, unless forgotten by {@link clear};
 * at most one reply per request is pending; the window always counts from the latest speech by
 * either party, so a reply is never judged unheard while someone is still talking.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations ("mark a spoken message as delivered only after checking its playback")
 */
import { contentStems, wordStems } from "./content-words.js";
import { isFiller } from "./exchange.js";
import { DEFAULT_TURN_GAP_MS } from "./turns.js";

/**
 * Quiet time, after the reply was offered and after the last speech by either party, with no
 * sentence carrying the reply, before it is judged unheard. In the 2026-11-10 call the model held
 * a commentary through the user's speech and spoke it 7.3 s after both had gone quiet; the window
 * leaves room for that, and no more, so a dropped reply is re-offered while it still matters.
 */
export const DEFAULT_REPLY_HEARD_WINDOW_MS = 10_000;

/**
 * Content words of its own the model's sentences must share with the reply for it to count as said
 * (or all of them, when it has fewer). Low enough for a paraphrase, high enough that a lead-in such
 * as "Right, I'll pass that along" rarely matches.
 */
export const REPLY_MATCH_MIN_WORDS = 3;

/** One complete sentence the voice model spoke. */
export interface SpokenSentence {
  readonly text: string;
  /**
   * Where it lies on the call's timeline, from the start of its first transcript fragment to the
   * end of the fragment that held its last word: compared only with other sentences' spans, to
   * find the pauses between them.
   */
  readonly startMs: number;
  readonly endMs: number;
  /** The part of its text that reached the bridge at or after `atMs` on the tracker's clock. */
  arrivedSince(atMs: number): string;
}

/** A reply being followed. */
export interface TrackedReply {
  /** The spoken request it answers, or null for an unattributed reply. */
  readonly requestId: string | null;
  /** The text Claude passed to `say`. */
  readonly text: string;
  /** Whether this is the reply offered a second time; a re-offer is never re-offered again. */
  readonly reoffer: boolean;
  /**
   * The user's words the reply was framed with as possibly out of date (it was written before
   * the session saw them), so a re-offer frames it the same way; null when it was current.
   */
  readonly staleSince: string | null;
  /**
   * The user's words of the request it answers ("" when none): the model saying them is restating
   * the question, not saying the reply.
   */
  readonly askedWith: string;
  /**
   * The user's words since the reply was first offered, which a re-offer's frame quotes to the
   * model ("" for a first offer): the model may say them back, so they are the user's too.
   */
  readonly quotedSince: string;
  /** When it was offered (the tracker's clock). */
  readonly offeredAt: number;
}

/** What became of a reply. */
export type ReplyVerdict =
  | { readonly kind: "voiced"; readonly reply: TrackedReply; readonly afterMs: number }
  | { readonly kind: "superseded"; readonly reply: TrackedReply }
  | { readonly kind: "unheard"; readonly reply: TrackedReply; readonly why: "quiet" | "call-ended" };

export interface ReplyTrackerDeps {
  readonly now: () => number;
  readonly setTimer: (fn: () => void, ms: number) => () => void;
  readonly onVerdict: (verdict: ReplyVerdict) => void;
  /** Defaults to {@link DEFAULT_REPLY_HEARD_WINDOW_MS}. */
  readonly windowMs?: number;
  /**
   * Model silence that ends a stretch of its speech, after which words heard for a reply are
   * forgotten. Defaults to the user's turn gap ({@link DEFAULT_TURN_GAP_MS}): a pause that long
   * ends a turn, so it ends one telling of a reply too.
   */
  readonly speechGapMs?: number;
}

/** The words a reply is recognised by: its content words, and all its words. */
interface ReplyWords {
  readonly content: ReadonlySet<string>;
  readonly all: ReadonlySet<string>;
}

/**
 * The words that recognise `reply`, given the words the user supplied, and how many must be heard:
 * its content words the user did not supply, three of them or all when fewer; only when it has no
 * such content word, its other words the user did not supply. Null when none is left: the reply
 * cannot be told from the user's words back.
 */
export function replyMatch(reply: ReplyWords, userWords: ReadonlySet<string>): { readonly words: ReadonlySet<string>; readonly needed: number } | null {
  const own = (words: ReadonlySet<string>): Set<string> => new Set([...words].filter((w) => !userWords.has(w)));
  const content = own(reply.content);
  if (content.size > 0) return { words: content, needed: Math.min(REPLY_MATCH_MIN_WORDS, content.size) };
  const all = own(reply.all);
  return all.size === 0 ? null : { words: all, needed: Math.min(REPLY_MATCH_MIN_WORDS, all.size) };
}

/** Whether `text` asks something: its last sentence ends in a question mark. */
function asks(text: string): boolean {
  return /\?["'”’)\]]*\s*$/u.test(text);
}

interface Pending {
  readonly reply: TrackedReply;
  readonly words: ReplyWords;
  /**
   * Every word the model's counted sentences said in the current stretch of its speech (text that
   * arrived after the offer), compared with the reply's words when judging it.
   */
  readonly heard: Set<string>;
  /**
   * Every word the user said in the request, in the words a stale reply was framed with, in the
   * words a re-offer quotes, and since the offer: none of them ever counts towards the match.
   */
  readonly userWords: Set<string>;
  cancel: () => void;
}

export class ReplyTracker {
  readonly #deps: ReplyTrackerDeps;
  #pending: Pending[] = [];
  /** Where the model's latest sentence ended; null before it has spoken. */
  #lastVoiceEndMs: number | null = null;

  constructor(deps: ReplyTrackerDeps) {
    this.#deps = deps;
  }

  /** Replies offered and not yet judged, oldest first. */
  pending(): readonly TrackedReply[] {
    return this.#pending.map((p) => p.reply);
  }

  /**
   * Starts following a reply that was just handed to the voice model. A reply still pending for
   * the same request is superseded first: Claude has said something newer, so the older one is
   * out of date and must never be offered again.
   */
  offer(reply: Omit<TrackedReply, "offeredAt">): void {
    this.supersede(reply.requestId);
    const entry: Pending = {
      reply: { ...reply, offeredAt: this.#deps.now() },
      words: { content: contentStems(reply.text), all: wordStems(reply.text) },
      heard: new Set(),
      userWords: wordStems(`${reply.askedWith} ${reply.staleSince ?? ""} ${reply.quotedSince}`),
      cancel: () => undefined,
    };
    this.#pending.push(entry);
    this.#arm(entry);
  }

  /**
   * The voice model spoke `sentence`: for each pending reply, the words of it that arrived after
   * the reply was offered are heard, and every reply whose words have now been heard within one
   * stretch of speech is voiced.
   */
  voiceSaid(sentence: SpokenSentence): void {
    if (this.#lastVoiceEndMs !== null && sentence.startMs - this.#lastVoiceEndMs > (this.#deps.speechGapMs ?? DEFAULT_TURN_GAP_MS)) this.#forgetHeard();
    this.#lastVoiceEndMs = Math.max(this.#lastVoiceEndMs ?? sentence.endMs, sentence.endMs);
    for (const entry of [...this.#pending]) {
      const since = sentence.arrivedSince(entry.reply.offeredAt);
      const counts = since !== "" && this.#counts(sentence.text, since, entry);
      if (counts) for (const word of wordStems(since)) entry.heard.add(word);
      if (this.#voiced(counts, entry)) {
        this.#settle(entry, { kind: "voiced", reply: entry.reply, afterMs: this.#deps.now() - entry.reply.offeredAt });
      } else {
        this.#arm(entry);
      }
    }
  }

  /**
   * Claude has a newer reply for `requestId` (null: none is meant): the reply pending for it, if
   * any, is superseded.
   */
  supersede(requestId: string | null): void {
    if (requestId === null) return;
    for (const older of this.#pending.filter((p) => p.reply.requestId === requestId)) {
      this.#settle(older, { kind: "superseded", reply: older.reply });
    }
  }

  /**
   * The user spoke `fragment`: the model's stretch of speech is over, so the words heard for each
   * pending reply are forgotten, and the quiet window starts again.
   */
  userSpoke(fragment: string): void {
    this.#forgetHeard();
    for (const entry of this.#pending) {
      for (const word of wordStems(fragment)) entry.userWords.add(word);
      this.#arm(entry);
    }
  }

  /** The call ended: nothing pending can be heard now. */
  callEnded(): void {
    this.#lastVoiceEndMs = null;
    for (const entry of [...this.#pending]) this.#settle(entry, { kind: "unheard", reply: entry.reply, why: "call-ended" });
  }

  /** Forgets every pending reply without a verdict (a re-bind: they belong to another session). */
  clear(): void {
    for (const entry of this.#pending) entry.cancel();
    this.#pending = [];
  }

  #forgetHeard(): void {
    for (const entry of this.#pending) entry.heard.clear();
  }

  /**
   * Whether `sentence`, of which `since` arrived after the reply was offered, may count towards it:
   * it brought words since, it is not a backchannel, and it is not a question unless the reply is.
   */
  #counts(sentence: string, since: string, entry: Pending): boolean {
    if (wordStems(since).size === 0 || isFiller(sentence)) return false;
    return !asks(sentence) || asks(entry.reply.text);
  }

  /** Whether enough of the reply has been heard, `counted` saying whether the latest sentence may count. */
  #voiced(counted: boolean, entry: Pending): boolean {
    // A reply with no words at all is voiced by the first sentence that may count.
    if (entry.words.all.size === 0) return counted;
    const match = replyMatch(entry.words, entry.userWords);
    if (match === null) return false;
    return [...match.words].filter((w) => entry.heard.has(w)).length >= match.needed;
  }

  #arm(entry: Pending): void {
    entry.cancel();
    entry.cancel = this.#deps.setTimer(() => {
      this.#settle(entry, { kind: "unheard", reply: entry.reply, why: "quiet" });
    }, this.#deps.windowMs ?? DEFAULT_REPLY_HEARD_WINDOW_MS);
  }

  #settle(entry: Pending, verdict: ReplyVerdict): void {
    if (!this.#pending.includes(entry)) return;
    entry.cancel();
    this.#pending = this.#pending.filter((p) => p !== entry);
    this.#deps.onVerdict(verdict);
  }
}
