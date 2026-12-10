/** The scenario fails when the hardware alert, audio cue or bridge report is missing. */
import { describe, expect, it } from "vitest";
import type { LoggedEvent } from "../../src/observability/events.js";
import { lostMicrophoneChecks, reportedLostValues, type LossEvidence } from "../../e2e/harness/lost-microphone.js";

const report = { seq: 1, kind: "surface.command", data: { name: "call.reportMicrophone" } } as unknown as LoggedEvent;
const loss: LossEvidence = { events: [report], commands: [], visible: true, tones: [380, 285], sent: [true] };

describe("lostMicrophoneChecks", () => {
  it("requires one report, one falling cue, a visible alert and silence from the far end", () => {
    expect(lostMicrophoneChecks(loss).every((check) => check.ok)).toBe(true);
    for (const wrong of [
      { sent: [true, true] }, { sent: [false] }, { events: [] }, { visible: false },
      { tones: [] }, { tones: [285, 380] }, { tones: [380, 285, 380, 285] },
      { commands: [{ atMs: 1, type: "session.commentary.append", delegationId: null, content: "Your microphone is gone.", eventId: null }] },
    ]) {
      expect(lostMicrophoneChecks({ ...loss, ...wrong }).some((check) => !check.ok)).toBe(true);
    }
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
