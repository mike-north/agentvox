/**
 * Tests for the judgements the lost-microphone call-loop scenarios make: they must fail when the
 * page reports twice or not at all, when the note is sent twice or not at all, or when the voice
 * line is not the shared phrase. The expected values are written from the stated requirement.
 *
 * @see https://w3c.github.io/mediacapture-main/#event-mediastreamtrack-ended
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LoggedEvent } from "../../src/observability/events.js";
import {
  deviceTrapScript,
  loadMicrophoneNotePhrases,
  reportedLostValues,
  lostMicrophoneChecks,
  MICROPHONE_NOTES_SOURCE,
  spokenLineIn,
  type LossEvidence,
  type MicrophoneNotePhrases,
} from "../../e2e/harness/lost-microphone.js";
import type { RecordedCommand } from "../../e2e/harness/voice-stand-in.js";

const PHRASES: MicrophoneNotePhrases = { lost: "Microphone lost", spokenLine: "I've lost your microphone.", finishSentence: "Finish first." };
const NOTE = `Microphone lost: it went away. Say once, plainly, in the first person: "${PHRASES.spokenLine}" Finish first.`;

function report(seq: number): LoggedEvent {
  return { seq, kind: "surface.command", data: { name: "call.reportMicrophone" } } as unknown as LoggedEvent;
}
function commentary(content: string): RecordedCommand {
  return { atMs: 1, type: "session.commentary.append", delegationId: null, content, eventId: null };
}
function evidence(over: Partial<LossEvidence> = {}): LossEvidence {
  return { events: [report(1)], commands: [commentary(NOTE)], phrases: PHRASES, spoken: PHRASES.spokenLine, sent: [true], ...over };
}
function failed(e: LossEvidence): string[] {
  return lostMicrophoneChecks(e).filter((c) => !c.ok).map((c) => c.name);
}

describe("lostMicrophoneChecks", () => {
  it("passes for one report, one note and the shared line", () => {
    expect(failed(evidence())).toEqual([]);
  });

  it("fails when the page never reports", () => {
    expect(failed(evidence({ events: [] }))).toEqual(["the page sent exactly one call.reportMicrophone"]);
  });

  it("fails when the page wrote no report, or one that says the microphone is not lost", () => {
    expect(failed(evidence({ sent: [] }))).toEqual(["the page wrote exactly one report, and it says lost"]);
    expect(failed(evidence({ sent: [false] }))).toEqual(["the page wrote exactly one report, and it says lost"]);
    expect(failed(evidence({ sent: [null] }))).toEqual(["the page wrote exactly one report, and it says lost"]);
  });

  it("fails when the page wrote the report twice, even if both say lost", () => {
    expect(failed(evidence({ sent: [true, true] }))).toEqual(["the page wrote exactly one report, and it says lost"]);
  });

  it("fails when the page reports twice", () => {
    expect(failed(evidence({ events: [report(1), report(2)] }))).toEqual(["the page sent exactly one call.reportMicrophone"]);
  });

  it("ignores other surface commands", () => {
    const other = { seq: 2, kind: "surface.command", data: { name: "call.setMuted" } } as unknown as LoggedEvent;
    expect(failed(evidence({ events: [report(1), other] }))).toEqual([]);
  });

  it("fails when the voice model gets no note", () => {
    const names = failed(evidence({ commands: [] }));
    expect(names).toContain("exactly one commentary carries the lost-microphone note");
  });

  it("fails when the voice model gets the note twice", () => {
    expect(failed(evidence({ commands: [commentary(NOTE), commentary(NOTE)] }))).toContain("exactly one commentary carries the lost-microphone note");
  });

  it("does not count other commentary as the note", () => {
    expect(failed(evidence({ commands: [commentary(NOTE), commentary("On it.")] }))).toEqual([]);
  });

  it("fails when the voice line is not the shared phrase", () => {
    expect(failed(evidence({ spoken: "Your mic is gone." }))).toEqual(["the voice line is the shared phrase"]);
    expect(failed(evidence({ spoken: null }))).toEqual(["the voice line is the shared phrase"]);
  });

  it("fails when the note asks for a different line than the shared phrase", () => {
    const reworded = commentary(NOTE.replace(PHRASES.spokenLine, "Mic gone."));
    expect(failed(evidence({ commands: [reworded] }))).toContain("the note asks for the shared spoken line");
  });

  it("fails everything note-related when the checkout has no phrases", () => {
    expect(failed(evidence({ phrases: null }))).toContain("the checkout under test defines the microphone note phrases");
  });
});

describe("reportedLostValues", () => {
  const frame = (name: string, args: unknown): string => JSON.stringify({ type: "command", id: "c1", name, args });

  it("reads the lost value of each report frame, in order", () => {
    expect(reportedLostValues([frame("call.reportMicrophone", { lost: true }), frame("call.reportMicrophone", { lost: false })])).toEqual([true, false]);
  });
  it("ignores other commands and frames that are not commands", () => {
    expect(reportedLostValues([frame("call.setMuted", { muted: true }), JSON.stringify({ type: "hello" }), "not json"])).toEqual([]);
  });
  it("counts a report whose lost is missing or not a boolean as null", () => {
    expect(reportedLostValues([frame("call.reportMicrophone", {}), frame("call.reportMicrophone", { lost: "yes" })])).toEqual([null, null]);
  });
  it("reads nothing from a non-array", () => {
    expect(reportedLostValues(undefined)).toEqual([]);
  });
});

describe("spokenLineIn", () => {
  it("reads the quoted first-person line", () => {
    expect(spokenLineIn(NOTE)).toBe(PHRASES.spokenLine);
  });
  it("returns null for text without one", () => {
    expect(spokenLineIn("On it.")).toBeNull();
  });
});

describe("deviceTrapScript", () => {
  it("ends the first capture as it is handed over only for a loss at start", () => {
    expect(deviceTrapScript("at-start")).toContain("if (true) lose()");
    expect(deviceTrapScript("mid-call")).toContain("if (false) lose()");
  });
});

describe("loadMicrophoneNotePhrases", () => {
  let checkout: string;
  beforeEach(() => {
    checkout = mkdtempSync(join(tmpdir(), "agentvox-micphrases-"));
  });
  afterEach(() => {
    rmSync(checkout, { recursive: true, force: true });
  });
  function write(source: string): void {
    const file = join(checkout, MICROPHONE_NOTES_SOURCE);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }

  it("returns the checkout's own table", async () => {
    write(`export const MICROPHONE_NOTE_PHRASES = { lost: "l", spokenLine: "s", finishSentence: "f" } as const;`);
    expect(await loadMicrophoneNotePhrases(checkout)).toEqual({ lost: "l", spokenLine: "s", finishSentence: "f" });
  });
  it("returns null without the module", async () => {
    expect(await loadMicrophoneNotePhrases(checkout)).toBeNull();
  });
  it("returns null when a phrase is missing", async () => {
    write(`export const MICROPHONE_NOTE_PHRASES = { lost: "l" };`);
    expect(await loadMicrophoneNotePhrases(checkout)).toBeNull();
  });
});
