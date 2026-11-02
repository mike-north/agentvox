/**
 * The spoken-request envelope is a cross-package contract: the plugin's status band
 * (agent-plugins/vox/hooks/register.tsx) and the voice-etiquette skill both recognise a spoken
 * request by its `[agentvox · request <id>]` tag, so its exact wording is pinned here by hand.
 * The same text is the plugin's `ENVELOPE` fixture in agent-plugins/vox/hooks/register.test.tsx.
 */
import { describe, expect, it } from "vitest";
import { renderDelegationEnvelope } from "../../src/core/contracts.js";
import { QUEUED_STOP_MESSAGE } from "../../src/core/delegation-router.js";

describe("renderDelegationEnvelope", () => {
  it("tags the message as Mike's request relayed by Agent Vox, quoting the trimmed transcript", () => {
    expect(renderDelegationEnvelope("d-42", "  Open the pull request and summarise the review.\n")).toBe(
      [
        "[agentvox · request d-42] Spoken request from Mike:",
        '"Open the pull request and summarise the review."',
        "Reply for voice with the `say` tool, or the `vox say` shell command if the tool is missing (≤2 sentences); anything long or visual goes in the terminal.",
      ].join("\n"),
    );
  });

  it("no longer uses the old delegation tag", () => {
    expect(renderDelegationEnvelope("d-1", "hi")).not.toMatch(/voice-claude|· delegation/);
  });
});

describe("QUEUED_STOP_MESSAGE", () => {
  it("carries the Agent Vox tag", () => {
    expect(QUEUED_STOP_MESSAGE).toMatch(/^\[agentvox\] Mike asked you to stop\./);
  });
});
