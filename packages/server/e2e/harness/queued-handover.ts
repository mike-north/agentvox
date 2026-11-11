/**
 * The judgements the queued hand-over scenario makes about the notes the voice model received for
 * a request handed over while the session was busy: that the note says the request is queued, that
 * no "working on it" note contradicts it, and that the started note follows the queued note once.
 *
 * Pure functions of the recorded notes and the checkout's phrase table, so `pnpm test` fails when
 * one is weakened or removed, not only a loop run. Responsible for nothing that starts or drives a
 * process, and for no judgement about the control (idle) request.
 */
import type { HandoverNotePhrases } from "./handover-phrases.js";
import type { Check } from "./scenario.js";
import type { RecordedCommand } from "./voice-stand-in.js";

/** Whether a note holds a phrase; a missing phrase table matches nothing. */
export function noteHas(note: RecordedCommand, phrase: string | undefined): boolean {
  return phrase !== undefined && note.content?.includes(phrase) === true;
}

/** The request's note says it is queued behind work already in progress. */
export function queuedNoteCheck(note: RecordedCommand, phrases: HandoverNotePhrases | null): Check {
  return { name: "the queued request's note says it is queued", ok: noteHas(note, phrases?.queued), evidence: JSON.stringify(note.content) };
}

/** None of the notes sent for a queued request says the session took it at once. */
export function noWorkingNoteCheck(notes: readonly RecordedCommand[], phrases: HandoverNotePhrases | null): Check {
  return {
    name: 'no "working on it" note was sent for the queued request',
    ok: phrases !== null && !notes.some((n) => noteHas(n, phrases.working)),
    evidence: `phrase: ${phrases?.working ?? "(unknown)"}`,
  };
}

/**
 * Once the request has started: a started note comes after the queued note, and exactly one was
 * sent. `notes` are all the notes for the request, in the order the voice model received them.
 */
export function startedNoteChecks(notes: readonly RecordedCommand[], phrases: HandoverNotePhrases | null): Check[] {
  const queuedAt = notes.findIndex((n) => noteHas(n, phrases?.queued));
  const startedAt = notes.findIndex((n) => noteHas(n, phrases?.started));
  const startedCount = notes.filter((n) => noteHas(n, phrases?.started)).length;
  return [
    { name: "the started note followed the queued note", ok: queuedAt !== -1 && startedAt > queuedAt, evidence: `queued note at ${String(queuedAt)}, started note at ${String(startedAt)} of ${String(notes.length)} notes` },
    { name: "the started note was sent exactly once", ok: startedCount === 1, evidence: `${String(startedCount)} started notes` },
  ];
}
