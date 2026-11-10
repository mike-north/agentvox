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
 * every sentence it speaks after the offer, since the model may split one reply over several
 * short sentences. A reply with enough content words is compared on those; a short one ("Done.",
 * "Yes, all done.") on all its words, function words included, since its content words alone
 * would be matched by almost anything. A backchannel ("Mm-hmm.") or a sentence that only repeats
 * the user's own words never counts: neither says the reply.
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

/**
 * Quiet time, after the reply was offered and after the last speech by either party, with no
 * sentence carrying the reply, before it is judged unheard. In the 2026-11-10 call the model held
 * a commentary through the user's speech and spoke it 7.3 s after both had gone quiet; the window
 * leaves room for that, and no more, so a dropped reply is re-offered while it still matters.
 */
export const DEFAULT_REPLY_HEARD_WINDOW_MS = 10_000;

/**
 * Words the model's sentences must share with the reply for it to count as said (or all of the
 * reply's, when it has fewer). Low enough for a paraphrase, high enough that a lead-in such as
 * "Right, I'll pass that along" rarely matches. A reply with fewer content words than this is
 * compared on all its words instead.
 */
export const REPLY_MATCH_MIN_WORDS = 3;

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
   * The user's words of the request it answers ("" when none): a sentence that only repeats them
   * is the model restating the question, not saying the reply.
   */
  readonly askedWith: string;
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
}

/**
 * How a reply is recognised in what the model says: the words compared (`stemsOf`), the reply's
 * own (`words`), and how many of them must be heard.
 */
interface ReplyMatch {
  readonly stemsOf: (text: string) => Set<string>;
  readonly words: ReadonlySet<string>;
  readonly needed: number;
}

/** How `reply` is recognised: on its content words when it has enough, else on all its words. */
export function replyMatch(reply: string): ReplyMatch {
  const content = contentStems(reply);
  if (content.size >= REPLY_MATCH_MIN_WORDS) return { stemsOf: contentStems, words: content, needed: REPLY_MATCH_MIN_WORDS };
  const all = wordStems(reply);
  return { stemsOf: wordStems, words: all, needed: Math.min(REPLY_MATCH_MIN_WORDS, all.size) };
}

interface Pending {
  readonly reply: TrackedReply;
  readonly match: ReplyMatch;
  /** The reply's words heard so far, across the model's sentences since the offer. */
  readonly heard: Set<string>;
  /**
   * Every word the user said in the request, in the words a stale reply was framed with, and
   * since the offer: a sentence made only of these is the user's words back, not the reply.
   */
  readonly userWords: Set<string>;
  cancel: () => void;
}

export class ReplyTracker {
  readonly #deps: ReplyTrackerDeps;
  #pending: Pending[] = [];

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
      match: replyMatch(reply.text),
      heard: new Set(),
      userWords: wordStems(`${reply.askedWith} ${reply.staleSince ?? ""}`),
      cancel: () => undefined,
    };
    this.#pending.push(entry);
    this.#arm(entry);
  }

  /**
   * The voice model spoke a sentence: it adds the words it shares with each pending reply, and
   * every reply whose words have now been heard is voiced.
   */
  voiceSaid(sentence: string): void {
    for (const entry of [...this.#pending]) {
      if (this.#counts(sentence, entry)) {
        for (const word of entry.match.stemsOf(sentence)) if (entry.match.words.has(word)) entry.heard.add(word);
      }
      if (this.#voiced(sentence, entry)) {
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

  /** The user spoke `fragment`: the quiet window starts again for every pending reply. */
  userSpoke(fragment: string): void {
    for (const entry of this.#pending) {
      for (const word of wordStems(fragment)) entry.userWords.add(word);
      this.#arm(entry);
    }
  }

  /** The call ended: nothing pending can be heard now. */
  callEnded(): void {
    for (const entry of [...this.#pending]) this.#settle(entry, { kind: "unheard", reply: entry.reply, why: "call-ended" });
  }

  /** Forgets every pending reply without a verdict (a re-bind: they belong to another session). */
  clear(): void {
    for (const entry of this.#pending) entry.cancel();
    this.#pending = [];
  }

  /** Whether `sentence` may count towards a reply: not a backchannel, not the user's words back. */
  #counts(sentence: string, entry: Pending): boolean {
    const said = wordStems(sentence);
    if (said.size === 0 || isFiller(sentence)) return false;
    return [...said].some((word) => !entry.userWords.has(word));
  }

  /** Whether enough of the reply has been heard, `sentence` being the latest the model spoke. */
  #voiced(sentence: string, entry: Pending): boolean {
    // A reply with no words at all is voiced by the first sentence that may count.
    if (entry.match.needed === 0) return this.#counts(sentence, entry);
    return entry.heard.size >= entry.match.needed;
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
