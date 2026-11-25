/**
 * A mid-reply run needs speech on both sides of the second commentary and an
 * unfinished first reply when that commentary arrives.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { describe, expect, it } from "vitest";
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

describe("say-mid-reply verdict", () => {
  it("cannot pass when the first reply finished before the second commentary", () => {
    const firstEnd = event(3, "voice.said", { text: "Thirteen, fourteen, fifteen." });
    const { checks } = evaluateSayMidReply([first, firstSpeech, firstEnd, second, secondSpeech], first, second);
    expect(scenarioOutcome(null, checks)).toBe("NOT EXERCISED");
  });

  it("passes when the second reply is spoken and the first ends after the second commentary", () => {
    const firstEnd = event(5, "voice.said", { text: "Thirteen, fourteen, fifteen." });
    const { checks } = evaluateSayMidReply([first, firstSpeech, second, firstEnd, secondSpeech], first, second);
    expect(scenarioOutcome(null, checks)).toBe("PASS");
  });

  it("fails when the second commentary interrupts the first reply but is never spoken", () => {
    const { checks } = evaluateSayMidReply([first, firstSpeech, second], first, second);
    expect(scenarioOutcome(null, checks)).toBe("FAIL");
  });

  it("recognizes the second reply when the transcript joins it to an unfinished count", () => {
    const joined = event(5, "voice.said", { text: "Eleven, twelve, and that is the second reply." });
    const { checks } = evaluateSayMidReply([first, firstSpeech, second, joined], first, second);
    expect(scenarioOutcome(null, checks)).toBe("PASS");
  });

  it("fails when the model mentions the second reply without speaking it", () => {
    const mention = event(5, "voice.said", { text: "I'm still waiting for the second reply." });
    const { checks } = evaluateSayMidReply([first, firstSpeech, second, mention], first, second);
    expect(scenarioOutcome(null, checks)).toBe("FAIL");
  });

  it("fails when the second reply marker is spoken only before its commentary", () => {
    const prematureMarker = event(3, "voice.said", { text: "And that is the second reply." });
    const { checks } = evaluateSayMidReply([first, firstSpeech, prematureMarker, second], first, second);
    expect(scenarioOutcome(null, checks)).toBe("FAIL");
  });
});
