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
} as const;

/**
 * What stands in for the stop and hang-up phrases inside text from outside the bridge when the
 * bridge hands it to the voice model (`core/triggers.ts` `nameTriggerPhrases`): the user's words a
 * frame quotes, and text the bridge reports (a reason the session gave, an error, a step Claude
 * took). The spoken name in brackets: a model that reads the text back says the name, which is no
 * phrase the bridge acts on, so repeating the bridge's text can never be what stops Claude or ends
 * the call. The approval and denial phrases have no name: they need a pending permission's
 * codeword, the bridge's own random pick, and nothing quoting the user reaches the model while a
 * permission is pending.
 */
export const TRIGGER_PHRASE_NAMES = {
  stop: `[${SPOKEN_TRIGGER_PHRASE_NAMES.stop}]`,
  hangUp: `[${SPOKEN_TRIGGER_PHRASE_NAMES.hangUp}]`,
} as const;
