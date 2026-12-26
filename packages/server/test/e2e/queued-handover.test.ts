/**
 * Tests for the judgements the queued hand-over scenario makes about the notes the voice model
 * received. Each must fail when its check is weakened or removed: the failing fixtures are the
 * mutations a broken bridge would produce (a queued request told as being worked on, a note that
 * says both, a request never queued). Expected values follow the stated requirement: a queued
 * request is told as queued and never as worked on, and told once more, after, when it starts.
 */
import { describe, expect, it } from "vitest";
import type { HandoverNotePhrases } from "../../e2e/harness/handover-phrases.js";
import { noteHas, noWorkingNoteCheck, queuedNoteCheck, startedNoteChecks } from "../../e2e/harness/queued-handover.js";
import type { RecordedCommand } from "../../e2e/harness/voice-stand-in.js";

const PHRASES: HandoverNotePhrases = {
  working: "is being worked on now",
  queued: "is queued behind work already in progress",
  started: "has now started",
  queuedAcknowledgement: "I'll get to that next.",
};

function note(content: string | null): RecordedCommand {
  return { atMs: 1, type: "session.thinking.append", delegationId: "r1", content, eventId: null };
}
const WORKING = note(`Request r1 ${PHRASES.working}.`);
const QUEUED = note(`Request r1 ${PHRASES.queued}.`);
const STARTED = note(`Request r1 ${PHRASES.started}.`);
const BOTH = note(`Request r1 ${PHRASES.queued}, and ${PHRASES.working}.`);

describe("noteHas", () => {
  it("matches a phrase in the note, and nothing without a phrase", () => {
    expect(noteHas(QUEUED, PHRASES.queued)).toBe(true);
    expect(noteHas(QUEUED, PHRASES.working)).toBe(false);
    expect(noteHas(QUEUED, undefined)).toBe(false);
    expect(noteHas(note(null), PHRASES.queued)).toBe(false);
  });
});

describe("queuedNoteCheck", () => {
  it("passes for a note that says queued", () => {
    expect(queuedNoteCheck(QUEUED, PHRASES).ok).toBe(true);
  });

  it("fails when a queued request's note says it is being worked on (a router sending the ordinary note)", () => {
    expect(queuedNoteCheck(WORKING, PHRASES).ok).toBe(false);
  });

  it("fails for a note with no content, and when the checkout has no phrase table", () => {
    expect(queuedNoteCheck(note(null), PHRASES).ok).toBe(false);
    expect(queuedNoteCheck(QUEUED, null).ok).toBe(false);
  });
});

describe("noWorkingNoteCheck", () => {
  it("passes when only queued and started notes were sent", () => {
    expect(noWorkingNoteCheck([QUEUED, STARTED], PHRASES).ok).toBe(true);
  });

  it("fails when the queued note also carries the working note", () => {
    expect(noWorkingNoteCheck([BOTH], PHRASES).ok).toBe(false);
  });

  it("fails when a working note was sent on its own, before or after the queued one", () => {
    expect(noWorkingNoteCheck([WORKING, QUEUED], PHRASES).ok).toBe(false);
    expect(noWorkingNoteCheck([QUEUED, WORKING], PHRASES).ok).toBe(false);
  });

  it("fails without a phrase table, since absence cannot be judged", () => {
    expect(noWorkingNoteCheck([QUEUED], null).ok).toBe(false);
  });
});

describe("startedNoteChecks", () => {
  const result = (notes: RecordedCommand[], phrases: HandoverNotePhrases | null = PHRASES) =>
    Object.fromEntries(startedNoteChecks(notes, phrases).map((c) => [c.name, c.ok]));
  const AFTER = "the started note followed the queued note";
  const ONCE = "the started note was sent exactly once";

  it("passes for queued then started once", () => {
    expect(result([QUEUED, STARTED])).toEqual({ [AFTER]: true, [ONCE]: true });
  });

  it("fails the order when the started note comes before the queued note", () => {
    expect(result([STARTED, QUEUED])).toEqual({ [AFTER]: false, [ONCE]: true });
  });

  it("fails the order when the request was never queued (queued decision always false)", () => {
    expect(result([WORKING, STARTED])).toEqual({ [AFTER]: false, [ONCE]: true });
  });

  it("fails the count when the started note is sent twice or never", () => {
    expect(result([QUEUED, STARTED, STARTED])).toEqual({ [AFTER]: true, [ONCE]: false });
    expect(result([QUEUED])).toEqual({ [AFTER]: false, [ONCE]: false });
  });

  it("fails both without a phrase table", () => {
    expect(result([QUEUED, STARTED], null)).toEqual({ [AFTER]: false, [ONCE]: false });
  });
});
