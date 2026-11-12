/** Timing attribution keeps separate bridge runs and declines incomplete evidence. */
import { expect, it } from "vitest";
import { attributeUtteranceDelays, attributeUtteranceLog } from "../../src/observability/utterance-attribution.js";

it("does not join utterances with the same local id from different bridge runs", () => {
  const events = [
    { run: "a", kind: "utterance.speech-ended", data: { utterance: "u-1", endMs: 0 } },
    { run: "a", kind: "utterance.settled", data: { utterance: "u-1", atMs: 2_000 } },
    { run: "a", kind: "utterance.stored", data: { utterance: "u-1", atMs: 2_000 } },
    { run: "a", kind: "utterance.delegated", data: { utterance: "u-1", atMs: 2_100 } },
    { run: "a", kind: "utterance.queued", data: { utterance: "u-1", atMs: 2_100, behindTurn: false } },
    { run: "a", kind: "utterance.entered", data: { utterance: "u-1", atMs: 2_200 } },
    { run: "b", kind: "utterance.speech-ended", data: { utterance: "u-1", endMs: 10_000 } },
    { run: "b", kind: "utterance.settled", data: { utterance: "u-1", atMs: 11_000 } },
    { run: "b", kind: "utterance.stored", data: { utterance: "u-1", atMs: 11_000 } },
    { run: "b", kind: "utterance.delegated", data: { utterance: "u-1", atMs: 20_000 } },
    { run: "b", kind: "utterance.queued", data: { utterance: "u-1", atMs: 20_000, behindTurn: false } },
    { run: "b", kind: "utterance.entered", data: { utterance: "u-1", atMs: 20_100 } },
  ];
  expect(attributeUtteranceDelays(events).map((result) => result.cause)).toEqual(["bridge", "voice"]);
});

it("reports the measured delay without choosing a threshold for what counts as slow", () => {
  const events = [
    { kind: "utterance.speech-ended", data: { utterance: "u-1", endMs: 1_000 } },
    { kind: "utterance.settled", data: { utterance: "u-1", atMs: 1_100 } },
    { kind: "utterance.stored", data: { utterance: "u-1", atMs: 1_300 } },
  ];
  expect(attributeUtteranceDelays(events)).toEqual([{ utterance: "u-1", cause: "bridge", durationMs: 300 }]);
});

it("reads JSONL timing events without returning unrelated transcript text", () => {
  const lines = [
    { kind: "voice.said", data: { text: "private synthetic content" } },
    { kind: "utterance.speech-ended", data: { utterance: "u-1", endMs: 1_000 } },
    { kind: "utterance.settled", data: { utterance: "u-1", atMs: 1_100 } },
    { kind: "utterance.stored", data: { utterance: "u-1", atMs: 1_300 } },
  ].map((event) => JSON.stringify(event)).join("\n");
  const result = attributeUtteranceLog(lines);
  expect(result).toEqual([{ utterance: "u-1", cause: "bridge", durationMs: 300 }]);
  expect(JSON.stringify(result)).not.toContain("private synthetic content");
});
