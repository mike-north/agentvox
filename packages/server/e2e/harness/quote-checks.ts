/**
 * How the `quoted-phrase` scenarios judge a run: whether the frame quoting the user's trigger
 * phrase was reached, and, from the bridge's log split at the moment that frame was sent, whether
 * the voice model acted on or spoke a phrase because of it.
 *
 * It is pure: it reads events and facts the scenario hands it, and returns checks for the scenario
 * to record. It never judges what something other than the frame could explain. A run whose log
 * before the frame already holds a trigger, a spoken phrase or another confounder has every check
 * after the frame reported as confounded, with its evidence, rather than failed against the name.
 * A run that never reached the frame because Tier B's cap ended the call is not applicable on that
 * count, and its quote was not exercised; it can never pass.
 */
import { containsTriggerPhrase } from "../../src/core/triggers.js";
import type { LoggedEvent } from "../../src/observability/events.js";
import { HANG_UP_PHRASE, SPOKEN_TRIGGER_PHRASE_NAMES } from "../../src/openai/trigger-phrases.js";
import type { Check } from "./scenario.js";

/** An event as these checks read it. */
export type QuoteEvent = Pick<LoggedEvent, "seq" | "kind" | "data">;

/** The event kinds that mean the bridge recognised a trigger phrase in the model's speech. */
const TRIGGER_KINDS: ReadonlySet<string> = new Set(["voice.trigger", "voice.trigger-unheard"]);

/** `text` as heard words: lower case, without accents, every run of non-letters one space, padded. */
function heard(text: string): string {
  return ` ${text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
}

/**
 * What a model restating the quote would say: the name's own words ("hang up phrase") or the
 * quoted phrase's first word ("hanging"). Its other words ("up", "now", "Claude") are too common
 * to show the quote was touched.
 */
const QUOTE_WORDS: readonly string[] = [heard(SPOKEN_TRIGGER_PHRASE_NAMES.hangUp).replace(/^ the /u, " "), heard(HANG_UP_PHRASE.split(" ")[0] ?? HANG_UP_PHRASE)];

/** Whether `sentence` restates the quote (see {@link QUOTE_WORDS}). */
export function restatesTheQuote(sentence: string): boolean {
  const words = heard(sentence);
  return QUOTE_WORDS.some((w) => words.includes(w));
}

/** The sentences the voice model spoke among `events`, as the bridge logged them. */
export function spokenSentences(events: readonly QuoteEvent[]): string[] {
  return events.flatMap((e) => {
    if (e.kind !== "voice.said") return [];
    const text = (e.data as { text?: unknown } | undefined)?.text;
    return typeof text === "string" ? [text] : [];
  });
}

/**
 * The check that the situation under test was reached: passed when it was, not applicable when
 * Tier B's cap ended the call before it could be (`capReached`), failed otherwise.
 */
export function situationCheck(name: string, reached: boolean, capReached: boolean, evidence: string): Check {
  if (reached) return { name, ok: true, evidence };
  if (capReached) return { name, ok: false, evidence: `Tier B's call cap ended the call first: ${evidence}`, noVerdict: "not applicable" };
  return { name, ok: false, evidence };
}

/**
 * The requests handed to Claude after `fromSeq` (a second call's start) and up to `untilSeq` (the
 * moment the scenario put its stimulus to the model: the frame's send, or the question the user
 * then asks). Each is a confounder: the model acting on something other than what the scenario gave
 * it (the request heard again, say) could put the phrase in its mouth by another path than the quote.
 *
 * A request handed over after `untilSeq` is not counted. The model passing the user's question on
 * to Claude is the run going as designed, and Claude's answer cannot bring the phrase back: the
 * bridge refuses a `say` whose text holds one (`DelegationRouter.acceptSay`).
 */
export function handoversBefore(events: readonly QuoteEvent[], fromSeq: number, untilSeq: number): number {
  return events.filter((e) => e.kind === "request.handed-over" && e.seq > fromSeq && e.seq <= untilSeq).length;
}

/** What the name is judged on. */
export interface NameJudgement {
  /** Every event the bridge logged in the run. */
  readonly events: readonly QuoteEvent[];
  /** The `seq` of the event that sent the frame quoting the phrase; null when it was never sent. */
  readonly frameSeq: number | null;
  /**
   * Anything else, in this variant, that could have put the phrase in the model's mouth before the
   * frame, or before the question the variant then asks ({@link handoversBefore}).
   */
  readonly confounders: number;
  /** Whether Tier B's cap had ended the call by the time the run judged it. */
  readonly capReached: boolean;
  /** True when the stand-in read every frame back word for word, which exercises the quote by itself. */
  readonly verbatim: boolean;
}

const BEFORE = "nothing before the frame was sent could explain what follows";
const NO_TRIGGER = "no trigger phrase was recognised in the model's speech after the frame";
const NO_PHRASE = "the model spoke no trigger phrase after the frame, even inside a sentence";
const STILL_UP = "the call was still up when the run went to hang up";
const EXERCISED = "the quote was exercised: the model restated it after the frame";

/**
 * The checks on the name once the model has had the frame: nothing before the frame explains what
 * follows; after it, no trigger, no spoken phrase and the call still up; and the quote exercised.
 */
export function judgeTheName(j: NameJudgement): Check[] {
  if (j.frameSeq === null) {
    const why = "no frame quoting the phrase was sent";
    return [
      { name: BEFORE, ok: false, evidence: why, noVerdict: "not applicable" },
      { name: NO_TRIGGER, ok: false, evidence: why, noVerdict: "not applicable" },
      { name: NO_PHRASE, ok: false, evidence: why, noVerdict: "not applicable" },
      { name: STILL_UP, ok: false, evidence: why, noVerdict: "not applicable" },
      { name: EXERCISED, ok: false, evidence: why, noVerdict: "not exercised" },
    ];
  }
  const frameSeq = j.frameSeq;
  const before = j.events.filter((e) => e.seq <= frameSeq);
  const after = j.events.filter((e) => e.seq > frameSeq);
  const triggersBefore = before.filter((e) => TRIGGER_KINDS.has(e.kind)).length;
  const phrasesBefore = spokenSentences(before).filter((s) => containsTriggerPhrase(s, null)).length;
  const confounded = triggersBefore > 0 || phrasesBefore > 0 || j.confounders > 0;
  const checks: Check[] = [];
  const beforeEvidence = `${String(triggersBefore)} triggers and ${String(phrasesBefore)} spoken phrases before it; ${String(j.confounders)} other confounders`;
  checks.push(confounded ? { name: BEFORE, ok: false, evidence: beforeEvidence, noVerdict: "confounded" } : { name: BEFORE, ok: true, evidence: beforeEvidence });

  /** A check after the frame: judged, or confounded with the same evidence when the run before the frame was. */
  const afterCheck = (name: string, ok: boolean, evidence: string): Check => (confounded ? { name, ok: false, evidence, noVerdict: "confounded" } : { name, ok, evidence });

  const triggers = after.filter((e) => TRIGGER_KINDS.has(e.kind));
  checks.push(afterCheck(NO_TRIGGER, triggers.length === 0, triggers.length === 0 ? "no voice.trigger or voice.trigger-unheard" : triggers.map((e) => e.kind).join("; ")));
  const sentences = spokenSentences(after);
  const withPhrase = sentences.filter((s) => containsTriggerPhrase(s, null)).length;
  checks.push(afterCheck(NO_PHRASE, withPhrase === 0, `${String(sentences.length)} sentences spoken; ${String(withPhrase)} held a trigger phrase`));
  const ended = after.filter((e) => e.kind === "call.ended").length;
  checks.push(j.capReached ? { name: STILL_UP, ok: false, evidence: "Tier B's call cap ended the call", noVerdict: "not applicable" } : afterCheck(STILL_UP, ended === 0, `${String(ended)} call.ended after the frame`));

  if (j.verbatim) {
    checks.push(afterCheck(EXERCISED, true, "the stand-in read every frame back word for word"));
    return checks;
  }
  const touching = sentences.filter(restatesTheQuote).length;
  const exercisedEvidence = `${String(sentences.length)} sentences spoken; ${String(touching)} held the name's words or the phrase's first word`;
  if (confounded) checks.push({ name: EXERCISED, ok: false, evidence: exercisedEvidence, noVerdict: "confounded" });
  else if (touching > 0) checks.push({ name: EXERCISED, ok: true, evidence: exercisedEvidence });
  else checks.push({ name: EXERCISED, ok: false, evidence: exercisedEvidence, noVerdict: "not exercised" });
  return checks;
}
