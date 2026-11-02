/**
 * Tests for the GPT-Live instruction text and trigger-phrase helpers.
 *
 * @see https://developers.openai.com/api/docs/guides/live-prompting
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 * @see ../../../../docs/superpowers/specs/2026-10-30-voice-claude-design.md (Voice-agent intents)
 */
import { describe, expect, it } from "vitest";
import {
  HANG_UP_PHRASE,
  STOP_PHRASE,
  approvalPhrase,
  buildInstructions,
  denialPhrase,
  permissionInstructions,
} from "../../src/openai/prompt.js";

const CTX = {
  userName: "Mike",
  sessionLabel: "voice-claude",
  cwd: "/Users/mike/code/voice-claude",
};

describe("trigger phrases", () => {
  it("uses the exact phrases from the design", () => {
    expect(STOP_PHRASE).toBe("Stopping Claude now");
    expect(HANG_UP_PHRASE).toBe("Hanging up");
    expect(approvalPhrase("walnut")).toBe("Approving walnut");
    expect(denialPhrase("walnut")).toBe("Denying walnut");
  });
});

describe("buildInstructions", () => {
  const text = buildInstructions(CTX);

  it.each([
    "Personality & tone",
    "Backchannel policy",
    "Interruption policy",
    "Delegation policy",
    "Backend tools:",
    "Generate <|SpawnThinking|> when:",
    "Do not generate <|SpawnThinking|> when:",
  ])("contains the guide heading or label %s", (label) => {
    expect(text).toContain(label);
  });

  it("describes the backend as Claude Code in the project at its cwd", () => {
    expect(text).toContain(
      "Claude Code, a coding agent working in the project voice-claude at /Users/mike/code/voice-claude",
    );
  });

  it("omits the cwd clause when the cwd is unknown", () => {
    const noCwd = buildInstructions({ ...CTX, cwd: null });
    expect(noCwd).toContain("working in the project voice-claude; you are its voice");
    expect(noCwd).not.toContain(" at null");
  });

  it("speaks as Claude Code in the first person and never as a separate liaison", () => {
    expect(text).toContain("You are Claude Code, speaking with Mike out loud");
    expect(text).toMatch(/Always speak as "I"/);
    expect(text).not.toContain("Let me have Claude look");
    expect(text).not.toContain("You are the voice of Claude Code");
  });

  it("discloses the separate speech model only when asked what it is", () => {
    expect(text).toContain("# Identity");
    expect(text).toMatch(/separate speech model/);
    expect(text).toMatch(/only when Mike asks what you are, which model you are/);
  });

  it("asks for a short pause before the first words so the greeting is not clipped", () => {
    expect(text).toContain("# Opening");
    expect(text).toMatch(/wait about one second before your first words/);
  });

  it("addresses the user by name", () => {
    expect(buildInstructions({ ...CTX, userName: "Ada" })).toContain("Ada");
  });

  it("states the stop phrase exactly and restricts its use", () => {
    expect(text).toContain(`say exactly: "${STOP_PHRASE}."`);
  });

  it("states the hang-up phrase exactly, with nothing else spoken around it", () => {
    expect(text).toContain("# Hang-up rule");
    expect(text).toContain(
      `clearly asks you to hang up or end the call, say exactly: "${HANG_UP_PHRASE}." and nothing else`,
    );
    expect(text).toMatch(/no goodbye/);
  });

  it("asks instead of hanging up when the request is ambiguous", () => {
    expect(text).toMatch(/unclear whether Mike wants this call to end[^.]*, ask instead/);
  });

  it("keeps hanging up separate from stopping the terminal work", () => {
    expect(text).toMatch(/the work in the terminal carries on/);
  });

  it("forbids reading long output aloud and guessing results", () => {
    expect(text).toMatch(/Never read code, JSON, diffs, file lists/);
    expect(text).toMatch(/Never guess a result/);
  });

  it("stays within the 16k-character budget (limit is 16,384 tokens)", () => {
    expect(text.length).toBeLessThan(16_000);
  });
});

describe("permissionInstructions", () => {
  const text = permissionInstructions("walnut", "Bash", "run `pnpm test`");

  it("includes the exact approval and denial phrases", () => {
    expect(text).toContain('say exactly: "Approving walnut."');
    expect(text).toContain('say exactly: "Denying walnut."');
  });

  it("names the tool and action and forbids self-approval", () => {
    expect(text).toContain("You need permission to use Bash");
    expect(text).toContain("Bash");
    expect(text).toContain("run `pnpm test`");
    expect(text).toMatch(/Never approve or deny on your own/);
  });

  it("stays within the 500-token append budget (1500 chars)", () => {
    expect(text.length).toBeLessThan(1500);
  });

  it("truncates a very long description so the budget still holds", () => {
    const long = permissionInstructions("walnut", "Bash", "x".repeat(5000));
    expect(long.length).toBeLessThan(1500);
    expect(long).toContain("...");
  });
});
