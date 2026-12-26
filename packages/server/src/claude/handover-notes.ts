/**
 * The texts the bridge appends to the voice model about a hand-over: whether Claude Code took a
 * spoken request at once or it waits behind work in progress, and, for one that waited, that it
 * has started. The delegation router sends them; the voice model's instructions
 * (`openai/prompt.ts`) describe them by the key phrases in {@link HANDOVER_NOTE_PHRASES}, so a
 * note cannot be reworded here without the instructions following.
 *
 * Responsible for the wording only: when each note is sent is the router's decision. Each note is
 * silent context (a thinking append), never a line the voice model reads out; the only speech it
 * asks for is the acknowledgement of the hand-over, and only when none has been given.
 *
 * The Claude phrasebook supplies the notes and instruction wording from these phrases.
 */

/**
 * The key phrases of the hand-over notes, which the instructions repeat word for word:
 *  - `working`: the session took the request at once.
 *  - `queued`: work already in progress is ahead of the request, and it waits for that to finish.
 *  - `started`: a request that was queued has now been taken up.
 *  - `queuedAcknowledgement`: the one line, in the voice model's first person, that acknowledges a
 *    queued request in place of the ordinary acknowledgement.
 */
export const HANDOVER_NOTE_PHRASES = {
  working: "now working on it in the terminal",
  queued: "queued behind work already in progress; it starts when that finishes",
  started: "has started on it",
  queuedAcknowledgement: "I'll get to that once I've finished what I'm on.",
} as const;

/**
 * What a hand-over note adds about a request with nothing ahead of it: the work is not finished,
 * and how to acknowledge it. The note can reach the voice model before or after GPT-Live's own
 * acknowledgement has played, so it asks for an acknowledgement only if none was given, and one
 * about passing the request on, never an outcome.
 */
export const NOT_DONE_YET =
  "It is not finished. If you have not acknowledged it yet, say briefly that you are on it; do not say it is done, noted or added. Claude's result will arrive as commentary.";

/**
 * What the queued note adds in place of {@link NOT_DONE_YET}: the acknowledgement, if none was
 * given yet, is the queued line instead of the ordinary one, so the user hears that the request
 * waits without hearing anything extra; one already given is not followed by a second.
 */
export const NOT_STARTED_YET = `It has not started. If you have not acknowledged it yet, acknowledge it with one short line that says so in the first person, such as "${HANDOVER_NOTE_PHRASES.queuedAcknowledgement}", in place of your usual acknowledgement; if you already acknowledged it, say nothing more now. Do not say it is done, noted or added. Claude's result will arrive as commentary.`;

/** The note for a request handed over to an idle session with nothing ahead of it. */
export const HANDED_OVER_ACK = `The request was handed to Claude Code, which is ${HANDOVER_NOTE_PHRASES.working}. ${NOT_DONE_YET}`;

/**
 * The note for a request handed over behind work already in progress: a spoken request still in
 * flight, or a turn the session is running for anything else. It is what the voice model
 * acknowledges the request from, and answers from when asked whether its words went through at once.
 */
export const QUEUED_ACK = `The request was handed to Claude Code and is ${HANDOVER_NOTE_PHRASES.queued}. ${NOT_STARTED_YET}`;

/**
 * The note for a request the voice model was told is queued, once it is taken up: it no longer
 * waits. Silent context, like a progress note, so nothing is said unprompted; without it the
 * queued note would stay the latest word on a request that is running, and the model would keep
 * saying it waits.
 */
export const STARTED_NOTE = `Background only, nothing to say now. The request that was queued is no longer waiting: Claude Code ${HANDOVER_NOTE_PHRASES.started}. It is not finished. Mention this only if asked whether it went through or how it is going.`;
