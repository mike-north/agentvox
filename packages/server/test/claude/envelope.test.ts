/**
 * The spoken-request envelope is a cross-package contract: the plugin's status band
 * (agent-plugins/vox/hooks/register.tsx) and the voice-etiquette skill both recognise a spoken
 * request by its `[agentvox · request <id>]` tag, so its exact wording is pinned here by hand.
 * The same text is the plugin's `ENVELOPE` fixture in agent-plugins/vox/hooks/register.test.tsx.
 * The request is attributed to the call's user by name, or to "the user" when the call carries
 * no name (see `core/user-name.ts`).
 */
import { describe, expect, it } from "vitest";
import { delegationIdOfPrompt, renderDelegationEnvelope } from "../../src/claude/envelope.js";
import { queuedStopMessage } from "../../src/core/delegation-router.js";

const REPLY_LINE =
  "Reply for voice with the `say` tool, or the `vox say` shell command if the tool is missing (≤2 sentences); anything long or visual goes in the terminal.";

describe("renderDelegationEnvelope", () => {
  it("tags the message as the named user's request relayed by Agent Vox, quoting the trimmed transcript", () => {
    expect(renderDelegationEnvelope("d-42", "  Open the pull request and summarise the review.\n", "Ada")).toBe(
      [
        "[agentvox · request d-42] Spoken request from Ada:",
        '"Open the pull request and summarise the review."',
        REPLY_LINE,
      ].join("\n"),
    );
  });

  it("attributes the request to the user when the call carries no name", () => {
    expect(renderDelegationEnvelope("d-42", "Run the tests.", null)).toBe(
      ["[agentvox · request d-42] Spoken request from the user:", '"Run the tests."', REPLY_LINE].join("\n"),
    );
  });

  it("no longer uses the old delegation tag", () => {
    expect(renderDelegationEnvelope("d-1", "hi", null)).not.toMatch(/voice-claude|· delegation/);
  });
});

describe("delegationIdOfPrompt", () => {
  it("reads the delegation id back out of an envelope it rendered", () => {
    expect(delegationIdOfPrompt(renderDelegationEnvelope("d-42", "Run the tests.", "Ada"))).toBe("d-42");
  });

  it("finds the tag when another session's relay preamble precedes it", () => {
    const relayed = `Another Claude session sent a message:\n\n${renderDelegationEnvelope("d_7", "hi", null)}`;
    expect(delegationIdOfPrompt(relayed)).toBe("d_7");
  });

  it("returns null for a typed prompt, for the stop message and for a tag mentioned mid-line", () => {
    expect(delegationIdOfPrompt("please run the tests")).toBeNull();
    expect(delegationIdOfPrompt(queuedStopMessage(null))).toBeNull();
    expect(delegationIdOfPrompt("see the earlier [agentvox · request d_1] message")).toBeNull();
  });
});

describe("queuedStopMessage", () => {
  it("carries the Agent Vox tag and names the call's user", () => {
    expect(queuedStopMessage("Ada")).toMatch(/^\[agentvox\] Ada asked you to stop\./);
  });

  it("says the user asked when the call carries no name", () => {
    expect(queuedStopMessage(null)).toMatch(/^\[agentvox\] The user asked you to stop\./);
  });
});
