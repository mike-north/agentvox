/**
 * The spoken trigger phrases: the exact sentences the voice model says to act on Claude Code
 * (stop, hang up, approve, deny), and the plain names that stand in for them wherever the bridge
 * quotes someone else's words to the model.
 *
 * Consent comes only from the voice model choosing to say one of these phrases. They are worded
 * here, put to the model in `openai/prompt.ts`, and recognised in the model's own speech by
 * `core/triggers.ts`; all three read them from this module, so the phrase the model is told to
 * say is the one the bridge listens for. Nothing else belongs here.
 */

/**
 * Exact sentence the voice model speaks when it decides to stop Claude's current work. The
 * server stops Claude only when it hears this phrase in the model's own speech, never from the
 * user's raw words.
 */
export const STOP_PHRASE = "Stopping Claude now";

/**
 * Exact sentence the voice model speaks, and the only thing it says, when the user asks it to
 * end the call. The bridge hears it in the model's own speech and hangs up once it has played.
 * It is a signal, not a farewell: the user wants the call to simply end, so it is kept as short
 * as a recognisable sentence can be. Ending the call never stops Claude's work in the terminal.
 */
export const HANG_UP_PHRASE = "Hanging up";

/** Exact sentence the voice model speaks to approve the pending permission with this codeword. */
export function approvalPhrase(codeword: string): string {
  return `Approving ${codeword}`;
}

/** Exact sentence the voice model speaks to deny the pending permission with this codeword. */
export function denialPhrase(codeword: string): string {
  return `Denying ${codeword}`;
}

/**
 * The words of each phrase's name, as the voice model is told to say them when it repeats a quote
 * or a report holding the name ({@link TRIGGER_PHRASE_NAMES}). They are ordinary words, so saying
 * them acts on nothing.
 */
export const SPOKEN_TRIGGER_PHRASE_NAMES = {
  stop: "the stop phrase",
  hangUp: "the hang-up phrase",
  approve: "the approval phrase",
  deny: "the denial phrase",
} as const;

/**
 * What stands in for a phrase the bridge acts on inside text from outside the bridge when the
 * bridge hands it to the voice model (`core/triggers.ts` `nameTriggerPhrases`): the user's words a
 * frame quotes, and text the bridge reports (a reason the session gave, an error, a step Claude
 * took). The spoken name in brackets: a model that reads the text back says the name, which is no
 * phrase the bridge acts on, so repeating the bridge's text can never be what stops Claude, ends
 * the call or settles a permission.
 *
 * The stop and hang-up phrases are named wherever such text holds them. The approval and denial
 * phrases exist only while a permission is pending, bound to its codeword, which is the bridge's
 * secret until the model says it: the user never hears it before a verdict, and no log or event
 * holds it. The page's captions do show it, in the verdict the model is speaking aloud at that
 * moment. That gives nothing away: it answers one permission, once, and only the model's own speech
 * is read for it, never the user's words or anything a page sends. Outside text can hold it only by
 * chance, and that chance is closed both ways: the codeword is picked so that the permission's own
 * announced text and the user's name do not hold it, and while it is pending, every commentary and
 * thinking append has its approval and denial phrases named at the router's exit
 * (`core/delegation-router.ts` `#voice`). Instructions are left alone there, because the append that
 * gives the model the phrases has to spell them.
 */
export const TRIGGER_PHRASE_NAMES = {
  stop: `[${SPOKEN_TRIGGER_PHRASE_NAMES.stop}]`,
  hangUp: `[${SPOKEN_TRIGGER_PHRASE_NAMES.hangUp}]`,
  approve: `[${SPOKEN_TRIGGER_PHRASE_NAMES.approve}]`,
  deny: `[${SPOKEN_TRIGGER_PHRASE_NAMES.deny}]`,
} as const;
