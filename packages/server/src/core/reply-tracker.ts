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
 * offer, and the name a frame gives a trigger phrase in them) never count towards the match: the
 * model saying them back ("So you want me to merge it?") is restating the question, not saying the
 * reply. A reply is compared on its own content
 * words, the ones the user did not supply, needing three of them or all it has when it has fewer;
 * function words ("is", "and", "the") never decide a match, since any restatement is full of them.
 * Only a reply with no content words at all ("Yes, it is.") is compared on its function words. A
 * reply whose content words are all the user's ("Merged." for "merge it", or "CI passed on the
 * branch." after "push the branch" and "did CI pass too?") has no words to match, whatever
 * function words it carries: it cannot be recognised, and is judged unheard: re-offered, so heard
 * twice at worst.
 *
 * A backchannel ("Mm-hmm.") never counts, and neither does a question unless the reply asks one:
 * the model asking "So you want the tests passing, is that right?" is checking the request, not
 * telling the user the result, even when it shares the result's words. The match must preserve
 * explicit negation and the reply's quantities. An opposite outcome can invalidate a matched
 * opening when a short continuation supplies the result. This is a word-based check: it cannot
 * tell which clause a negation belongs to in speech such as "no longer X, but Y".
 *
 * Responsible for the pending replies, the match and the verdicts. Not responsible for what a
 * verdict leads to (the router re-offers or records it) or for wording anything the
 * model is sent.
 *
 * Once the match has been met in some stretch, the reply is begun. A reply of several sentences
 * is followed further, to its end (its last words), so the bridge knows when the model has
 * finished telling it; the end may come in a later stretch, after a backchannel from the user or a
 * pause before a short last sentence. A begun reply is voiced when its end is heard, and also when
 * it settles without it (the window runs out, or a newer reply replaces it after the model
 * stopped): the model condenses a long reply in its own words and often drops its last ones, so a
 * missing end alone says nothing. When a multi-sentence reply's last sentence has no distinct
 * words to identify its end, the whole-reply match only begins it; a quiet settlement voices it.
 * A one-sentence reply is voiced on the whole-reply match.
 *
 * The one exception is the bridge itself cutting into a reply: it sent the model something that
 * takes the floor at once (a permission question, {@link ReplyTracker.floorTaken}) while the
 * newest reply the model began was short of its end, the model had spoken words of it within
 * {@link REPLY_SENTENCE_GAP_MS}, and the conversation had not moved on from it (no turn of the
 * user's, no newer reply begun since). That reply is judged then: unheard for the
 * rest (`cut`), so it is offered again; or `cut-by-user` when the user had already spoken over it
 * while the model was saying it, since stopping was their choice. Speech after the floor was taken
 * (answering the question, say) cannot count as speaking over the reply: it is judged by then.
 *
 * A newer reply for the same request replaces one the model has not begun, or one it is saying
 * at that moment; one the model began and stopped is voiced instead. A cut reply's re-offer is
 * never replaced; it is the last chance the user has to hear it.
 *
 * Invariants: every offered reply gets exactly one verdict, unless forgotten by {@link clear};
 * at most one reply per request is pending, besides a cut reply's re-offer; the window always
 * counts from the latest speech by either party (the model's counted fragment by fragment, not
 * only when a sentence completes), so a reply is never judged unheard while someone is still
 * talking. An offer made during standby starts its window when inference resumes. An offer that
 * already had a chance to be spoken keeps its window through standby.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations ("mark a spoken message as delivered only after checking its playback")
 */
import { contentStems, wordStems } from "./content-words.js";
import { isFiller } from "./exchange.js";
import { replyQuantities, type ReplyQuantity } from "./reply-quantities.js";
import { SentenceSplitter, nameTriggerPhrases } from "./triggers.js";
import { DEFAULT_TURN_GAP_MS } from "./turns.js";

/**
 * Quiet time, after the reply was offered and after the last speech by either party, with no
 * sentence carrying the reply, before it is judged unheard. In the 2026-11-10 call the model held
 * a commentary through the user's speech and spoke it 7.3 s after both had gone quiet; the window
 * leaves room for that, and no more, so a dropped reply is re-offered while it still matters.
 */
export const DEFAULT_REPLY_HEARD_WINDOW_MS = 10_000;

/**
 * How long after the model last spoke words of a reply it can still be telling it. A permission
 * question sent later than this after the reply's last words did not cut into it; the model had
 * stopped telling it already. The value is the 96th percentile, in the live bridge's logged calls,
 * of the time from one sentence of a reply arriving to the next one arriving (1,201 gaps; median
 * 2.8 s, 95th percentile 7.1 s). That time is the silence between the sentences plus the next
 * sentence's own audio. The silence alone, estimated by taking off the next sentence's words at
 * speaking pace, is mostly under 2 s, so this is a deliberately generous window: it would rather
 * offer a reply again that did not need it than miss one that was cut.
 */
export const REPLY_SENTENCE_GAP_MS = 7_500;

/**
 * Content words of its own the model's sentences must share with the reply for it to count as said
 * (or all of them, when it has fewer). Low enough for a paraphrase, high enough that a lead-in such
 * as "Right, I'll pass that along" rarely matches.
 */
export const REPLY_MATCH_MIN_WORDS = 3;

/**
 * How a reply's end is recognised: its last {@link REPLY_END_WORDS} distinct words the user did not
 * supply, counted back from the end of its last sentence and skipping any an earlier sentence also
 * has, of which the model must say {@link REPLY_END_MIN_WORDS} (or all, when there are fewer) in
 * one stretch. The last words, not any of the last sentence's: a sentence can be long (a count from
 * one to fifteen), and its start says nothing about whether the model reached its end. Two of
 * three, so a paraphrase of the ending passes and one stray shared word does not.
 */
export const REPLY_END_WORDS = 3;
export const REPLY_END_MIN_WORDS = 2;

/** A fragment of the voice model's speech, part of a sentence not yet complete. */
export interface SpokenFragment {
  readonly text: string;
  /** Where it lies on the call's timeline; compared only with the user's speech on that timeline. */
  readonly startMs: number;
  readonly endMs: number;
}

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
  /** Reports an unconfirmed standby reply to its originating shell request, even across a reoffer. */
  readonly reportUnconfirmed?: () => void;
  /** The first append of this offer, shared by its retry so a standby cue follows both attempts. */
  readonly originalAppendId?: string;
  /** The spoken request it answers, or null for an unattributed reply. */
  readonly requestId: string | null;
  /** The author named when the reply needs additional voice framing. */
  readonly agent?: string;
  /** The text passed to `say`. */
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

/**
 * The word stems of `words`, the user's own, together with those of the same words as a frame quotes
 * them: a frame names each stop or hang-up phrase in the user's words ("[the hang-up phrase]"), and
 * the model reading the quote back says the name, so the name's words are the user's too.
 */
function suppliedWords(words: string): Set<string> {
  return new Set([...wordStems(words), ...wordStems(nameTriggerPhrases(words))]);
}

/** What became of a reply. */
export type ReplyVerdict =
  | { readonly kind: "voiced"; readonly reply: TrackedReply; readonly afterMs: number }
  | { readonly kind: "superseded"; readonly reply: TrackedReply }
  /** The model began the reply, the user spoke over it, and then the bridge cut into it: heard as far as they wanted. */
  | { readonly kind: "cut-by-user"; readonly reply: TrackedReply }
  /**
   * Not heard: never begun before the conversation went quiet (`quiet`), begun and cut into by the
   * bridge before its end with nobody speaking over it (`cut`), or the call ended first
   * (`call-ended`).
   */
  | { readonly kind: "unheard"; readonly reply: TrackedReply; readonly why: "quiet" | "cut" | "call-ended" }
  | { readonly kind: "unheard"; readonly reply: TrackedReply; readonly why: "append-rejected"; readonly code: string };

export interface ReplyTrackerDeps {
  readonly now: () => number;
  readonly setTimer: (fn: () => void, ms: number) => () => void;
  /** A transcript match is stronger than a verdict based on partial speech followed by quiet. */
  readonly onVerdict: (verdict: ReplyVerdict, appendId: string | null, transcriptMatched: boolean) => void;
  /** Defaults to {@link DEFAULT_REPLY_HEARD_WINDOW_MS}. */
  readonly windowMs?: number;
  /**
   * Model silence that ends a stretch of its speech, after which words heard for a reply are
   * forgotten. Defaults to the user's turn gap ({@link DEFAULT_TURN_GAP_MS}): a pause that long
   * ends a turn, so it ends one telling of a reply too.
   */
  readonly speechGapMs?: number;
}

/**
 * The words a reply is recognised by: its content words, and all its words; and, for a reply of
 * several sentences, its last sentence and the ones before it, to find its end (null for one
 * sentence: only the whole can be matched).
 */
interface ReplyWords {
  readonly content: ReadonlySet<string>;
  readonly all: ReadonlySet<string>;
  readonly outcomes: ReadonlySet<string>;
  readonly negated: boolean;
  readonly quantities: readonly ReplyQuantity[];
  readonly ending: { readonly last: string; readonly earlier: string } | null;
}

/** `reply`'s words; see {@link ReplyWords}. */
function replyWords(reply: string): ReplyWords {
  const splitter = new SentenceSplitter();
  const sentences = splitter.push(reply);
  const tail = splitter.flush();
  if (tail !== null) sentences.push(tail);
  const last = sentences.pop();
  const ending = last === undefined || sentences.length === 0 ? null : { last, earlier: sentences.join(" ") };
  const outcome = outcomeText(reply);
  return {
    content: contentStems(reply), all: wordStems(reply), outcomes: wordStems(outcome),
    negated: isNegated(outcome), quantities: replyQuantities(reply), ending,
  };
}

/** Outcome wording with common equivalents and affirmative emphasis made explicit. */
function outcomeText(text: string): string {
  return text
    .replace(/\b(?:did\s+not|didn['’]t)\s+(?:pass|succeed)\b/giu, "failed")
    .replace(/\b(?:(?:is|are|was|were)n['’]t|not)\s+(?:only|just)\b/giu, "");
}

/** Explicit English negation, including contractions, in normalized outcome wording. */
function isNegated(text: string): boolean {
  return /\b(?:not|no|never|neither|nor|nothing|none|without|cannot|\w+n['’]t)\b/iu.test(text);
}

/** Opposite outcomes where ordinary shared context can swamp the word giving the result. */
const OPPOSITE_OUTCOMES = [
  ["pass", "fail"],
  ["succeed", "fail"],
  ["success", "failur"],
  ["green", "red"],
  ["ready", "unready"],
  ["valid", "invalid"],
] as const;

/** Distinctive words in a short outcome follow-up such as “They failed.” */
const OUTCOME_STEMS: ReadonlySet<string> = new Set(OPPOSITE_OUTCOMES.flat());

/** An explicit opposite outcome in related speech defeats a match based on its other words. */
function reversesOutcome(reply: ReadonlySet<string>, speech: ReadonlySet<string>): boolean {
  return OPPOSITE_OUTCOMES.some(([a, b]) =>
    (reply.has(a) && !reply.has(b) && speech.has(b)) || (reply.has(b) && !reply.has(a) && speech.has(a)),
  );
}

/**
 * The words that recognise `reply`, given the words the user supplied, and how many must be heard:
 * its content words the user did not supply, three of them or all when fewer; only when it has no
 * such content word, its other words the user did not supply. Null when none is left, or when the
 * reply has content words and every one is the user's: it cannot be told from the user's words back.
 */
export function replyMatch(reply: ReplyWords, userWords: ReadonlySet<string>): { readonly words: ReadonlySet<string>; readonly needed: number } | null {
  const own = (words: ReadonlySet<string>): Set<string> => new Set([...words].filter((w) => !userWords.has(w)));
  const content = own(reply.content);
  if (content.size > 0) return { words: content, needed: Math.min(REPLY_MATCH_MIN_WORDS, content.size) };
  if (reply.content.size > 0) return null;
  const all = own(reply.all);
  return all.size === 0 ? null : { words: all, needed: Math.min(REPLY_MATCH_MIN_WORDS, all.size) };
}

/** Whether `text` asks something: its last sentence ends in a question mark. */
function asks(text: string): boolean {
  return /\?["'”’)\]]*\s*$/u.test(text);
}

/**
 * The words that end `reply`, given the words the user supplied, and how many must be heard (see
 * {@link REPLY_END_WORDS}), compared the way {@link replyMatch} compares the whole. Null when it has
 * one sentence, or its last says nothing of its own: the whole can still be matched, but only
 * a one-sentence reply is finished by that match.
 */
export function replyEnd(reply: ReplyWords, userWords: ReadonlySet<string>): { readonly words: ReadonlySet<string>; readonly needed: number } | null {
  if (reply.ending === null) return null;
  if (reply.content.size > 0 && ![...reply.content].some((w) => !userWords.has(w))) return null;
  const onContent = reply.content.size > 0;
  const stemsOf = onContent ? contentStems : wordStems;
  const earlier = stemsOf(reply.ending.earlier);
  const words = new Set<string>();
  // Each word of the last sentence, last first: stemsOf a single word is that word's stem, or none.
  for (const word of reply.ending.last.split(/\s+/u).reverse()) {
    for (const stem of stemsOf(word)) if (!earlier.has(stem) && !userWords.has(stem)) words.add(stem);
    if (words.size >= REPLY_END_WORDS) break;
  }
  if (words.size === 0) return null;
  return { words, needed: Math.min(REPLY_END_MIN_WORDS, words.size) };
}

interface Pending {
  readonly reply: TrackedReply;
  readonly words: ReplyWords;
  /**
   * Every word the model's counted sentences said in the current stretch of its speech (text that
   * arrived after the offer), compared with the reply's words when judging it.
   */
  readonly heard: Set<string>;
  /** Whether related speech in this stretch preserved the reply's explicit negation. */
  heardNegation: boolean;
  /** Values heard for each quantity, indexed by the assertion in the offered reply. */
  readonly heardQuantities: Set<ReplyQuantity>;
  /** Whether the match was met, in some stretch: the model began saying the reply. */
  begun: boolean;
  /** Whether the user spoke (not a backchannel) while the model was saying the reply, before the floor was taken. */
  userSpokeOver: boolean;
  /**
   * The model's latest speech carrying the reply (a fragment or sentence sharing its words): where
   * it ends on the call's timeline (`untilMs`, for the user's speech), and until when its audio
   * plays on the tracker's clock (`audioUntil`). Null before it said any of it.
   */
  said: { untilMs: number; audioUntil: number } | null;
  /**
   * Whether the conversation has moved on from the reply since it was begun: the user took a turn
   * (not a backchannel), or the model began a reply offered after it. Never a sentence of the
   * model's alone: a connective of its own ("Let me count it out.") or a pause after a word the user
   * also said ("One,") is still the same telling.
   */
  movedOn: boolean;
  /** Whether this is the re-offer of a reply that was cut: no newer reply replaces it. */
  readonly cutReoffer: boolean;
  /**
   * Every word the user said in the request, in the words a stale reply was framed with, in the
   * words a re-offer quotes, and since the offer: none of them ever counts towards the match.
   */
  readonly userWords: Set<string>;
  /** Whether the model was in standby at the offer and has yet to resume inference. */
  waitingForResume: boolean;
  readonly clientEventId: string | null;
  cancel: () => void;
}

export class ReplyTracker {
  readonly #deps: ReplyTrackerDeps;
  #pending: Pending[] = [];
  #voicePaused = false;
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
   * Starts following a reply that was just handed to the voice model (`cut`: a re-offer of a reply
   * that was cut off). A reply still pending for the same request is dealt with first, as
   * {@link supersede} says.
   */
  offer(reply: Omit<TrackedReply, "offeredAt">, options: { readonly cut?: boolean; readonly clientEventId?: string | null } = {}): void {
    this.supersede(reply.requestId);
    const entry: Pending = {
      reply: { ...reply, offeredAt: this.#deps.now() },
      words: replyWords(reply.text),
      heard: new Set(),
      heardNegation: false,
      heardQuantities: new Set(),
      begun: false,
      userSpokeOver: false,
      said: null,
      movedOn: false,
      cutReoffer: reply.reoffer && options.cut === true,
      userWords: suppliedWords(`${reply.askedWith} ${reply.staleSince ?? ""} ${reply.quotedSince}`),
      waitingForResume: this.#voicePaused,
      clientEventId: options.clientEventId ?? null,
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
    const now = this.#deps.now();
    if (this.#lastVoiceEndMs !== null && sentence.startMs - this.#lastVoiceEndMs > (this.#deps.speechGapMs ?? DEFAULT_TURN_GAP_MS)) this.#forgetHeard();
    this.#lastVoiceEndMs = Math.max(this.#lastVoiceEndMs ?? sentence.endMs, sentence.endMs);
    for (const entry of [...this.#pending]) {
      const since = sentence.arrivedSince(entry.reply.offeredAt);
      const counts = since !== "" && this.#counts(sentence.text, since, entry);
      const carries = counts && this.#carries(since, entry);
      if (counts && this.#contradicts(sentence.text, since, carries, entry, now)) {
        this.#discardTelling(entry);
        this.#arm(entry);
        continue;
      }
      if (counts) for (const word of wordStems(since)) entry.heard.add(word);
      if (carries) {
        if (isNegated(outcomeText(since))) entry.heardNegation = true;
        entry.said = { untilMs: Math.max(entry.said?.untilMs ?? sentence.endMs, sentence.endMs), audioUntil: Math.max(entry.said?.audioUntil ?? now, now) };
      }
      const wasBegun = entry.begun;
      if (this.#voiced(counts, entry)) {
        this.#settle(entry, this.#voicedVerdict(entry), entry.words.all.size > 0);
      } else {
        this.#arm(entry);
      }
      // The model began a newer reply: it has moved on from every older one.
      if (!wasBegun && entry.begun) this.#movedOnBefore(entry);
    }
  }

  /** A related sentence, or a bare outcome continuing a telling, can disprove it. */
  #contradicts(sentence: string, since: string, carries: boolean, entry: Pending, now: number): boolean {
    const outcome = outcomeText(sentence);
    // A pronoun and a result can finish the current telling without repeating its subject.
    const continues = entry.begun && !entry.movedOn && this.#beingTold(entry, now)
      && [...contentStems(outcome)].every((word) => OUTCOME_STEMS.has(word));
    if ((carries || continues) && reversesOutcome(entry.words.outcomes, wordStems(outcome))) return true;
    if (!carries) return false;
    if (!entry.words.negated && isNegated(outcome)) return true;
    return this.#quantityChanged(since, entry);
  }

  /** Record unchanged values and reject an explicit replacement for a quantity's unit. */
  #quantityChanged(since: string, entry: Pending): boolean {
    const expected = entry.words.quantities;
    if (expected.length === 0) return false;
    for (const spoken of replyQuantities(since)) {
      const sameUnit = expected.filter((quantity) => quantity.unit === spoken.unit);
      const candidates = sameUnit.length > 0 ? sameUnit : expected.filter((quantity) => quantity.unit === "" || spoken.unit === "");
      const sameValue = candidates.filter((quantity) => quantity.value === spoken.value);
      if (sameValue.length === 0 && sameUnit.length > 0) return true;
      for (const quantity of sameValue) entry.heardQuantities.add(quantity);
    }
    return false;
  }

  /**
   * Claude has a newer reply for `requestId` (null: none is meant), sent now: the reply pending
   * for it is superseded if the model has not begun it or is saying it now; one it began and
   * stopped is voiced, told as far as the model chose to. A cut reply's re-offer stays pending.
   */
  supersede(requestId: string | null): void {
    if (requestId === null) return;
    const now = this.#deps.now();
    for (const older of this.#pending.filter((p) => p.reply.requestId === requestId && !p.cutReoffer)) {
      const stopped = older.begun && !(older.said !== null && now <= older.said.audioUntil + this.#gapMs());
      this.#settle(older, stopped ? this.#quietVerdict(older) : { kind: "superseded", reply: older.reply });
    }
  }

  /**
   * Claude has a newer reply for `requestId` that is held back, not sent: only a pending reply the
   * model has not begun is superseded. One it has begun stays followed until it is heard, cut, or
   * the newer reply is sent ({@link supersede}).
   */
  supersedeUnbegun(requestId: string | null): void {
    if (requestId === null) return;
    for (const older of this.#pending.filter((p) => p.reply.requestId === requestId && !p.cutReoffer && !p.begun)) {
      this.#settle(older, { kind: "superseded", reply: older.reply });
    }
  }

  /**
   * The model is speaking `fragment` (part of a sentence not yet complete), which arrived now: the
   * quiet window starts again for every pending reply, so a long sentence never runs it out, and a
   * fragment carrying a reply shows the model is still saying it. Its audio is taken to play from
   * its arrival for as long as it lasts.
   */
  voiceSpeaking(fragment: SpokenFragment): void {
    const audioUntil = this.#deps.now() + Math.max(0, fragment.endMs - fragment.startMs);
    for (const entry of this.#pending) {
      // A fragment is too short to show the model moved on, so it only ever extends the reply.
      if (this.#counts(fragment.text, fragment.text, entry) && this.#carries(fragment.text, entry)) {
        entry.said = { untilMs: Math.max(entry.said?.untilMs ?? fragment.endMs, fragment.endMs), audioUntil: Math.max(entry.said?.audioUntil ?? audioUntil, audioUntil) };
      }
      this.#arm(entry);
    }
  }

  /**
   * The user spoke `fragment`, beginning at `startMs` on the call's timeline: the model's stretch of
   * speech is over, so the words heard for each pending reply are forgotten, and the quiet window
   * starts again. Speech that is not a backchannel, begun while the model was still saying a
   * reply, means the user spoke over it.
   */
  userSpoke(fragment: string, startMs: number): void {
    for (const entry of this.#pending) {
      if (isFiller(fragment)) continue;
      if (entry.said !== null && startMs <= entry.said.untilMs + this.#gapMs()) entry.userSpokeOver = true;
      // The user's turn: the conversation has moved on from a reply the model had begun.
      if (entry.begun) entry.movedOn = true;
    }
    this.#forgetHeard();
    for (const entry of this.#pending) {
      for (const word of wordStems(fragment)) entry.userWords.add(word);
      this.#arm(entry);
    }
  }

  /**
   * The bridge just sent the voice model something it says at once, ahead of whatever it was
   * telling (a permission question): the reply the model began last, and has not finished, was cut
   * into, and is judged now. It is `cut`, or `cut-by-user` when the user had spoken over it first.
   * Every other begun reply is one the conversation had moved on from (see `Pending.movedOn`; only
   * the reply begun last can lack that) and is voiced, as is the last one if the user has taken a
   * turn since, or if the model last spoke words of it longer ago than {@link REPLY_SENTENCE_GAP_MS}:
   * it had stopped telling it before the question came. Replies not begun stay pending, since the
   * model may still tell them.
   */
  floorTaken(): void {
    const now = this.#deps.now();
    for (const entry of this.#pending.filter((p) => p.begun)) {
      if (entry.userSpokeOver) this.#settle(entry, { kind: "cut-by-user", reply: entry.reply });
      else if (entry.movedOn || !this.#beingTold(entry, now)) this.#settle(entry, this.#voicedVerdict(entry));
      else this.#settle(entry, { kind: "unheard", reply: entry.reply, why: "cut" });
    }
  }

  /** Whether the model spoke words of `entry` recently enough, at `now`, to be telling it still. */
  #beingTold(entry: Pending, now: number): boolean {
    return entry.said !== null && now - entry.said.audioUntil <= REPLY_SENTENCE_GAP_MS;
  }

  /** The model began `entry`: it has moved on from every other reply it had begun. */
  #movedOnBefore(entry: Pending): void {
    for (const other of this.#pending) {
      if (other !== entry && other.begun) other.movedOn = true;
    }
  }

  /**
   * Resume gives offers made in standby a fresh window. A running window keeps its deadline:
   * speaking an active offer would have produced a transcript and postponed standby.
   */
  setVoicePaused(paused: boolean): void {
    if (this.#voicePaused === paused) return;
    this.#voicePaused = paused;
    if (paused) return;
    for (const entry of this.#pending) {
      if (!entry.waitingForResume) continue;
      entry.waitingForResume = false;
      this.#arm(entry);
    }
  }

  /** Waits for wake on offers caught by the pause and reports whether any reply is waiting. */
  holdAcrossPause(ids: ReadonlySet<string>): boolean {
    let held = false;
    for (const entry of this.#pending) {
      if (entry.clientEventId === null || !ids.has(entry.clientEventId)) continue;
      entry.waitingForResume = true;
      entry.cancel();
      held = true;
    }
    return held;
  }

  /** Identifies the reply the provider is acknowledging, independently of its original append. */
  replyForAppend(clientEventId: string): TrackedReply | undefined {
    return this.#pending.find((candidate) => candidate.clientEventId === clientEventId)?.reply;
  }

  /** An explicit rejection settles the correlated offer even while inference is paused. */
  rejectAppend(clientEventId: string, code: string): void {
    const entry = this.#pending.find((candidate) => candidate.clientEventId === clientEventId);
    if (entry !== undefined) this.#settle(entry, { kind: "unheard", reply: entry.reply, why: "append-rejected", code });
  }

  /** The call ended: nothing pending can be heard now. */
  callEnded(): void {
    this.#voicePaused = false;
    this.#lastVoiceEndMs = null;
    for (const entry of [...this.#pending]) this.#settle(entry, { kind: "unheard", reply: entry.reply, why: "call-ended" });
  }

  /** Forgets every pending reply without a verdict (a re-bind: they belong to another session). */
  clear(): void {
    for (const entry of this.#pending) entry.cancel();
    this.#pending = [];
  }

  #forgetHeard(): void {
    for (const entry of this.#pending) this.#forgetStretch(entry);
  }

  /** A later stretch starts with fresh evidence and may still finish an established telling. */
  #forgetStretch(entry: Pending): void {
    entry.heard.clear();
    entry.heardNegation = false;
    entry.heardQuantities.clear();
  }

  /** Contradictory speech cannot complete this telling, even if its opening matched. */
  #discardTelling(entry: Pending): void {
    this.#forgetStretch(entry);
    entry.begun = false;
    entry.said = null;
    entry.userSpokeOver = false;
    entry.movedOn = false;
  }

  #gapMs(): number {
    return this.#deps.speechGapMs ?? DEFAULT_TURN_GAP_MS;
  }

  /** Whether `text` shares any of the words the reply is recognised by. */
  #carries(text: string, entry: Pending): boolean {
    const match = replyMatch(entry.words, entry.userWords);
    return match !== null && [...wordStems(text)].some((word) => match.words.has(word));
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
    if ((!entry.words.negated || entry.heardNegation) && entry.words.quantities.every((quantity) => entry.heardQuantities.has(quantity))
      && heardOf(match.words, entry.heard) >= match.needed) entry.begun = true;
    if (!entry.begun) return false;
    // Begun in this stretch or an earlier one; its end must be heard in this one.
    const end = replyEnd(entry.words, entry.userWords);
    return end === null ? entry.words.ending === null : heardOf(end.words, entry.heard) >= end.needed;
  }

  /**
   * The verdict for a reply that settles with no end heard and no cut by the bridge: never begun
   * (unheard), or begun and told as far as the model chose to (voiced).
   */
  #quietVerdict(entry: Pending): ReplyVerdict {
    return entry.begun ? this.#voicedVerdict(entry) : { kind: "unheard", reply: entry.reply, why: "quiet" };
  }

  #voicedVerdict(entry: Pending): ReplyVerdict {
    return { kind: "voiced", reply: entry.reply, afterMs: this.#deps.now() - entry.reply.offeredAt };
  }

  #arm(entry: Pending): void {
    // Late transcripts in standby cannot extend an established heard window.
    if (this.#voicePaused && !entry.waitingForResume) return;
    entry.cancel();
    if (entry.waitingForResume) return;
    entry.cancel = this.#deps.setTimer(() => {
      this.#settle(entry, this.#quietVerdict(entry));
    }, this.#deps.windowMs ?? DEFAULT_REPLY_HEARD_WINDOW_MS);
  }

  #settle(entry: Pending, verdict: ReplyVerdict, transcriptMatched = false): void {
    if (!this.#pending.includes(entry)) return;
    entry.cancel();
    this.#pending = this.#pending.filter((p) => p !== entry);
    this.#deps.onVerdict(verdict, entry.clientEventId, transcriptMatched);
  }
}

/** How many of `words` were heard. */
function heardOf(words: ReadonlySet<string>, heard: ReadonlySet<string>): number {
  return [...words].filter((w) => heard.has(w)).length;
}
