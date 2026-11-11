/**
 * The wording of the note the bridge appends when the call's microphone is lost. The decision it
 * implements: the voice model says so once, aloud, in the first person, without naming Claude, and
 * the line can never be heard as a trigger phrase (stop, hang up, approve or deny).
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations (commentary appends are spoken)
 */
import { describe, expect, it } from "vitest";
import { MICROPHONE_LOST_NOTE, MICROPHONE_NOTE_PHRASES } from "../../src/core/microphone-notes.js";
import { containsTriggerPhrase, detectTrigger } from "../../src/core/triggers.js";
import { approvalPhrase, denialPhrase } from "../../src/openai/trigger-phrases.js";

describe("MICROPHONE_NOTE_PHRASES", () => {
  it("speaks the loss in the first person, without naming Claude", () => {
    expect(MICROPHONE_NOTE_PHRASES.spokenLine).toBe("I've lost your microphone.");
    expect(MICROPHONE_NOTE_PHRASES.spokenLine).not.toMatch(/Claude/u);
  });

  // The voice finishes the sentence it is saying, then says the mic is lost, so the line never cuts a reply off.
  it("waits for the end of the sentence in progress, then says it", () => {
    expect(MICROPHONE_NOTE_PHRASES.finishSentence).toBe(
      "If you are in the middle of a sentence, finish that sentence first, then say it.",
    );
    expect(containsTriggerPhrase(MICROPHONE_NOTE_PHRASES.finishSentence, null)).toBe(false);
  });

  it("cannot fire a trigger phrase, whatever permission might be pending", () => {
    const line = MICROPHONE_NOTE_PHRASES.spokenLine;
    expect(detectTrigger(line, null)).toBeNull();
    expect(detectTrigger(line, { codeword: "walnut" })).toBeNull();
    expect(containsTriggerPhrase(line, null)).toBe(false);
  });
});

describe("MICROPHONE_LOST_NOTE", () => {
  it("opens with the label the instructions name, and quotes the spoken line word for word", () => {
    expect(MICROPHONE_LOST_NOTE.startsWith(`${MICROPHONE_NOTE_PHRASES.lost}: `)).toBe(true);
    expect(MICROPHONE_LOST_NOTE).toContain(`"${MICROPHONE_NOTE_PHRASES.spokenLine}"`);
  });

  it("asks the voice to finish the sentence it is saying before the line", () => {
    expect(MICROPHONE_LOST_NOTE).toContain(`"${MICROPHONE_NOTE_PHRASES.spokenLine}" ${MICROPHONE_NOTE_PHRASES.finishSentence}`);
  });

  it("asks for the line once and nothing else", () => {
    expect(MICROPHONE_LOST_NOTE).toMatch(/Say once/u);
    expect(MICROPHONE_LOST_NOTE).toMatch(/ask nothing, and do not repeat it/u);
  });

  it("holds no trigger phrase of its own", () => {
    expect(containsTriggerPhrase(MICROPHONE_LOST_NOTE, null)).toBe(false);
    expect(MICROPHONE_LOST_NOTE).not.toContain(approvalPhrase(""));
    expect(MICROPHONE_LOST_NOTE).not.toContain(denialPhrase(""));
  });

  it("stays well under GPT-Live's 500-token append cap", () => {
    // Four characters a token is a generous English average; this keeps the note far below it.
    expect(MICROPHONE_LOST_NOTE.length).toBeLessThan(500);
  });
});
