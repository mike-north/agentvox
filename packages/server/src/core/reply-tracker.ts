/**
 * Following each reply from `say` until the voice model visibly speaks it.
 *
 * GPT-Live gives no signal that a commentary was spoken, deferred or dropped:
 * `session.commentary.appended` "acknowledges the added commentary without guaranteeing exact
 * wording or completed audio playback", and the model paraphrases. The only evidence is what the
 * model then says, which the router sees sentence by sentence. A reply that reaches the model while
 * the user is talking may be held and spoken seconds later, or never (both are in the
 * 2026-11-10 call log). So each offered reply stays pending until a sentence the model speaks
 * carries its content words (voiced), or until the conversation has been quiet for a window with
 * no such sentence (unheard).
 *
 * Responsible for the pending replies, the match and the verdicts. Not responsible for what a
 * verdict leads to (the router re-offers or records it) or for wording anything the
 * model is sent.
 *
 * Invariants: every offered reply gets exactly one verdict, unless forgotten by {@link clear};
 * the window always counts from the latest speech by either party, so a reply is never judged
 * unheard while someone is still talking.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations ("mark a spoken message as delivered only after checking its playback")
 */
import { contentStems } from "./content-words.js";

/**
 * Quiet time, after the reply was offered and after the last speech by either party, with no
 * sentence carrying the reply, before it is judged unheard. In the 2026-11-10 call the model held
 * a commentary through the user's speech and spoke it 7.3 s after both had gone quiet; the window
 * leaves room for that, and no more, so a dropped reply is re-offered while it still matters.
 */
export const DEFAULT_REPLY_HEARD_WINDOW_MS = 10_000;

/**
 * Content words a spoken sentence must share with the reply for it to count as the reply being
 * said (or all of the reply's, when it has fewer). Low enough for a paraphrase, high enough that a
 * lead-in such as "Right, I'll pass that along" rarely matches.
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
   * Whether the model was told it may skip this reply (it was out of date when sent); such a
   * reply's silence may be the model doing as told, so it is not re-offered.
   */
  readonly mayBeSkipped: boolean;
  /** When it was offered (the tracker's clock). */
  readonly offeredAt: number;
}

/** What became of a reply. */
export type ReplyVerdict =
  | { readonly kind: "voiced"; readonly reply: TrackedReply; readonly afterMs: number }
  | { readonly kind: "unheard"; readonly reply: TrackedReply; readonly why: "quiet" | "call-ended" };

export interface ReplyTrackerDeps {
  readonly now: () => number;
  readonly setTimer: (fn: () => void, ms: number) => () => void;
  readonly onVerdict: (verdict: ReplyVerdict) => void;
  /** Defaults to {@link DEFAULT_REPLY_HEARD_WINDOW_MS}. */
  readonly windowMs?: number;
}

interface Pending {
  readonly reply: TrackedReply;
  readonly stems: ReadonlySet<string>;
  cancel: () => void;
}

/** True when `sentence` carries enough of the reply's content words to count as saying it. */
export function speaksReply(sentence: string, replyStems: ReadonlySet<string>): boolean {
  const said = contentStems(sentence);
  if (replyStems.size === 0) return said.size > 0;
  let shared = 0;
  for (const word of said) if (replyStems.has(word)) shared += 1;
  return shared >= Math.min(REPLY_MATCH_MIN_WORDS, replyStems.size);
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

  /** Starts following a reply that was just handed to the voice model. */
  offer(reply: Omit<TrackedReply, "offeredAt">): void {
    const entry: Pending = { reply: { ...reply, offeredAt: this.#deps.now() }, stems: contentStems(reply.text), cancel: () => undefined };
    this.#pending.push(entry);
    this.#arm(entry);
  }

  /** The voice model spoke a sentence: every pending reply it carries is voiced. */
  voiceSaid(sentence: string): void {
    for (const entry of [...this.#pending]) {
      if (speaksReply(sentence, entry.stems)) this.#settle(entry, { kind: "voiced", reply: entry.reply, afterMs: this.#deps.now() - entry.reply.offeredAt });
      else this.#arm(entry);
    }
  }

  /** Someone spoke (either party): the quiet window starts again for every pending reply. */
  speechHeard(): void {
    for (const entry of this.#pending) this.#arm(entry);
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
