/**
 * The text the bridge appends to the voice model when the call's microphone is lost: the device
 * in use went away and no other could be opened, so the user can no longer be heard. The user may
 * not be looking at the screen, so the voice model says so once, aloud.
 *
 * Responsible for the wording only: when the note is sent (once per loss) is the delegation
 * router's decision, and what counts as lost is the page's (`web/default-microphone.ts`). The
 * voice model's instructions (`openai/prompt.ts`) describe the note by the phrases in
 * {@link MICROPHONE_NOTE_PHRASES}, so neither side can be reworded without the other following.
 *
 * The spoken line is the voice model's own first person, never names Claude, and is not a trigger
 * phrase (`core/triggers.ts`), so saying it can never stop Claude, hang up or answer a permission.
 *
 * Imports nothing, so both the router and the instructions can depend on it.
 */

/**
 * The phrases the note and the instructions share word for word:
 *  - `lost`: the label the note opens with, which the instructions name.
 *  - `spokenLine`: the one line the voice model says about it.
 *  - `finishSentence`: when to say it. A sentence in progress (often Claude's spoken reply) is
 *    finished first, so the note never cuts it off; the user cannot be heard either way.
 */
export const MICROPHONE_NOTE_PHRASES = {
  lost: "Microphone lost",
  spokenLine: "I've lost your microphone.",
  finishSentence: "If you are in the middle of a sentence, finish that sentence first, then say it.",
} as const;

/**
 * The note sent as commentary (meant to be spoken) once the call's microphone is lost. It asks for
 * the one line and nothing else: no question, since no answer could be heard, and no repeat, after
 * the sentence the voice model is saying, if any.
 */
export const MICROPHONE_LOST_NOTE = `${MICROPHONE_NOTE_PHRASES.lost}: the microphone this call was using went away and no other could be opened, so nothing said on the call can be heard until one comes back. Say once, plainly, in the first person: "${MICROPHONE_NOTE_PHRASES.spokenLine}" ${MICROPHONE_NOTE_PHRASES.finishSentence} Say nothing else about it, ask nothing, and do not repeat it.`;
