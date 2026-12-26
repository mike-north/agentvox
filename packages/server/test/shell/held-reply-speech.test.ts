/**
 * Unit tests for what counts as the voice model saying a held reply during a stop, given speech
 * attributed to that reply's own append.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 * @see https://github.com/mike-north/agentvox/issues/321
 */
import { expect, it } from "vitest";
import { saysReply } from "../../src/shell/held-reply-speech.js";

const REPLY = { text: "The parser is fixed and all forty tests pass.", askedWith: "Fix the parser and run the tests" };

it.each([
  ["its own words", REPLY, REPLY.text],
  ["a paraphrase", REPLY, "Okay, so the fix is in. Forty of forty tests are passing."],
  ["a transcript still missing its last punctuation", REPLY, "the parser is fixed and all forty tests pass"],
  ["a reply made only of the user's words", { text: "The build passed.", askedWith: "Check whether the build passed" }, "The build passed."],
  ["a one-word reply that would pass for a backchannel", { text: "Yes.", askedWith: "Is it done?" }, "Yes"],
  ["a reply that asks, asked", { text: "Should I merge the branch?", askedWith: "" }, "Should I merge that branch?"],
])("counts %s as saying the reply", (_what, reply, transcript) => {
  expect(saysReply(reply, transcript)).toBe(true);
});

it.each([
  ["silence", REPLY, ""],
  ["a lead-in", REPLY, "One moment, here is what came back."],
  ["the user's request said back", REPLY, "You asked me to fix the parser and run the tests."],
  ["a question sharing its words", REPLY, "So you want all forty tests to pass and the parser fixed?"],
  ["the reply said back as a question", { text: "The build passed.", askedWith: "" }, "The build passed?"],
  ["a reversed negation", { text: "The release is ready.", askedWith: "" }, "The release is not ready."],
])("does not count %s", (_what, reply, transcript) => {
  expect(saysReply(reply, transcript)).toBe(false);
});
