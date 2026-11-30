/**
 * The first reply's speech must span acceptance of the second commentary on the session clock.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 * @see https://developers.openai.com/api/docs/api-reference/live (commentary and output transcript events)
 */
import { describe, expect, it } from "vitest";
import type { VoiceTimelineEvent } from "../../e2e/harness/bridge.js";
import { scenarioOutcome } from "../../e2e/harness/report.js";
import { evaluateSayMidReply } from "../../e2e/scenarios/say-mid-reply.js";
import type { LoggedEvent } from "../../src/observability/events.js";

/** Bridge events can share a timestamp even though the sequence orders them. */
function event(seq: number, kind: LoggedEvent["kind"], data: unknown): LoggedEvent {
  return { v: 1, ts: "2026-11-10T12:00:00.000Z", seq, run: "test", level: "info", src: "bridge", kind, msg: "", data };
}

const first = event(1, "voice.command.sent", { kind: "commentary", chars: 100 });
const firstSpeech = event(2, "voice.said", { text: "A status line gives a short update." });
const second = event(4, "voice.command.sent", { kind: "commentary", chars: 28 });
const secondSpeech = event(6, "voice.said", { text: "And that is the second reply." });

const firstCommand = { type: "session.commentary.append", event_id: "first", delegation_id: "request", content: "One, two, three … fifteen." } as const;
const firstAck = { type: "session.commentary.appended", event_id: "ack-first", client_event_id: "first", start_ms: 100, end_ms: 100 } as const;
const secondCommand = { type: "session.commentary.append", event_id: "second", delegation_id: "request", content: "And that is the second reply." } as const;
const secondAck = { type: "session.commentary.appended", event_id: "ack-second", client_event_id: "second", start_ms: 500, end_ms: 500 } as const;

function speech(delta: string, start_ms: number, end_ms: number): VoiceTimelineEvent {
  return { type: "session.output_transcript.delta", event_id: `speech-${String(start_ms)}`, delta, start_ms, end_ms };
}

const completeCount = "One, two, three, four, five, six, seven, eight, nine, ten, eleven, twelve, thirteen, fourteen, fifteen.";
const countStarts = speech("One, two, thr", 300, 450);
const countOverlaps = speech("ee, four, five", 450, 520);
const overlap = [firstCommand, firstAck, countStarts, secondCommand, secondAck, countOverlaps];

describe("say-mid-reply verdict", () => {
  it("does not count a finished reply whose sentence was logged after the second commentary", () => {
    const firstEnd = event(5, "voice.said", { text: "Thirteen, fourteen, fifteen." });
    const timeline = [firstCommand, firstAck, secondCommand, secondAck, speech(completeCount, 150, 480)];
    const { checks } = evaluateSayMidReply([first, firstSpeech, second, firstEnd, secondSpeech], first, second, timeline);
    expect(scenarioOutcome(null, checks)).toBe("NOT EXERCISED");
  });

  it("treats a count ending at the acceptance boundary as finished", () => {
    const firstEnd = event(3, "voice.said", { text: "Thirteen, fourteen, fifteen." });
    const timeline = [firstCommand, firstAck, speech(completeCount, 150, 500), secondCommand, secondAck];
    const { checks } = evaluateSayMidReply([first, firstSpeech, firstEnd, second, secondSpeech], first, second, timeline);
    expect(scenarioOutcome(null, checks)).toBe("NOT EXERCISED");
  });

  it("passes when the second reply is spoken and the first ends after the second commentary", () => {
    const firstEnd = event(5, "voice.said", { text: "Thirteen, fourteen, fifteen." });
    const timeline = [...overlap, speech(", six, seven, eight, nine, ten, eleven, twelve, thirteen, fourteen, fifteen.", 520, 920),
      speech(" And that is the second reply.", 950, 1100)];
    const { checks } = evaluateSayMidReply([first, firstSpeech, second, firstEnd, secondSpeech], first, second, timeline);
    expect(scenarioOutcome(null, checks)).toBe("PASS");
  });

  it("fails when the second commentary interrupts the first reply but is never spoken", () => {
    const { checks } = evaluateSayMidReply([first, firstSpeech, second], first, second, overlap);
    expect(scenarioOutcome(null, checks)).toBe("FAIL");
  });

  it("recognizes the second reply when the transcript joins it to an unfinished count", () => {
    const joined = event(5, "voice.said", { text: "One, two, three, four, five, six, and that is the second reply." });
    const timeline = [...overlap, speech(", six, and that is the sec", 520, 580), speech("ond reply.", 580, 610)];
    const { checks } = evaluateSayMidReply([first, firstSpeech, second, joined], first, second, timeline);
    expect(scenarioOutcome(null, checks)).toBe("PASS");
  });

  it("fails when the model mentions the second reply without speaking it", () => {
    const mention = event(5, "voice.said", { text: "I'm still waiting for the second reply." });
    const timeline = [...overlap, speech(". I'm still waiting for the second reply.", 530, 650)];
    const { checks } = evaluateSayMidReply([first, firstSpeech, second, mention], first, second, timeline);
    expect(scenarioOutcome(null, checks)).toBe("FAIL");
  });

  it("fails when the second reply marker is spoken only before its commentary", () => {
    const prematureMarker = event(3, "voice.said", { text: "And that is the second reply." });
    const { checks } = evaluateSayMidReply([first, firstSpeech, prematureMarker, second], first, second, overlap);
    expect(scenarioOutcome(null, checks)).toBe("FAIL");
  });

  it("fails when the second marker was spoken before acceptance but logged after sending", () => {
    const timeline = [
      firstCommand, firstAck,
      speech("And that is the second reply. ", 150, 290),
      countStarts, secondCommand, secondAck, countOverlaps,
    ];
    const { checks } = evaluateSayMidReply([first, firstSpeech, second, secondSpeech], first, second, timeline);
    expect(scenarioOutcome(null, checks)).toBe("FAIL");
  });

  it.each([
    ["a gap in first-reply speech", [firstCommand, firstAck, speech("One, two, three, four", 300, 450), secondCommand, secondAck, speech(", five.", 510, 530)]],
    ["a fragment mixing the first and second replies", [firstCommand, firstAck, countStarts, secondCommand, secondAck, speech("ee, four. And that is the second reply.", 450, 550)]],
    ["a different command's acknowledgment", [...overlap.filter((event) => event !== secondAck), { ...secondAck, client_event_id: "unrelated" }]],
    ["zero-duration transcript context", [firstCommand, firstAck, secondCommand, secondAck, speech(completeCount, 150, 150)]],
  ] satisfies [string, VoiceTimelineEvent[]][])("gives no verdict for %s", (_reason, timeline) => {
    const { checks } = evaluateSayMidReply([first, firstSpeech, second, secondSpeech], first, second, timeline);
    expect(scenarioOutcome(null, checks)).toBe("CONFOUNDED");
  });
});
