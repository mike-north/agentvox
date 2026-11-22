/**
 * Feedback is a deliberate user workflow: only a sanitized description of Agent Vox behavior may
 * reach an issue, after the user has reviewed and approved the exact draft. These structural
 * contracts inspect the shipped instructions without invoking the workflow or writing to GitHub.
 *
 * @see https://code.claude.com/docs/en/skills (plugin naming and invocation controls)
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** Read the installed source so a missing skill fails before any content assertion can pass. */
function feedbackSkill(): string {
  return readFileSync(join(process.env["VOX_PLUGIN_SOURCE"] ?? "", "skills", "vox-feedback", "SKILL.md"), "utf8");
}

describe("vox-feedback publication contract", () => {
  it("is available by slash command and cannot be invoked by Claude", () => {
    const meta = /^---\n([\s\S]*?)\n---\n/.exec(feedbackSkill())?.[1] ?? "";
    expect(meta).toMatch(/^name: vox-feedback$/m);
    expect(meta).toMatch(/^user-invocable: true$/m);
    expect(meta).toMatch(/^disable-model-invocation: true$/m);
    expect(meta).not.toMatch(/^allowed-tools:/m);
  });

  it("prominently restricts reports to product behavior and excludes conversation content", () => {
    const text = feedbackSkill().replace(/\s+/g, " ");
    expect(text.indexOf("## Privacy")).toBeLessThan(text.indexOf("## Gather"));
    expect(text).toMatch(/never.*quotes.*paraphrases/i);
    for (const forbidden of [
      "project names", "repository names", "file paths", "code", "session names",
      "working directories", "people's names", "links", "tokens", "screenshots", "transcripts",
      "logs", "raw `vox doctor` output",
    ]) expect(text).toContain(forbidden);
    for (const behavior of [
      "call setup", "teardown", "microphone", "speaker", "latency", "turn-taking",
      "interruption", "request relay", "spoken reply", "trigger phrases", "voice approvals",
      "band", "companion page", "phone links", "session binding", "error messages", "install", "setup", "docs",
    ]) expect(text).toContain(behavior);
    expect(text).toContain("a request about a code change");
    expect(text).toContain("a long answer");
    expect(text).toMatch(/Before showing.*re-read.*remove/i);
  });

  it("gathers only needed facts and gives each report kind its intended label and structure", () => {
    const text = feedbackSkill().replace(/\s+/g, " ");
    expect(text).toMatch(/one short question at a time/i);
    expect(text).toMatch(/what.*did.*expected.*happened.*how often/i);
    expect(text).toMatch(/Bug report.*`bug`.*Steps.*Expected.*Actual/);
    expect(text).toMatch(/Enhancement request.*`enhancement`.*Problem.*Desired outcome/);
    expect(text).toMatch(/General feedback.*`feedback`.*What works.*What does not/);
    for (const environment of ["vox --version", "claude --version", "OS", "browser", "unknown"]) {
      expect(text).toContain(environment);
    }
  });

  it("requires review of the exact draft and renewed approval after edits", () => {
    const text = feedbackSkill().replace(/\s+/g, " ");
    expect(text).toMatch(/exact title, label and body/);
    expect(text).toMatch(/explicit yes.*this conversation/);
    expect(text).toMatch(/changed.*show.*again.*new.*yes/i);
    expect(text).toMatch(/Silence.*not.*approval/i);
  });

  it("uses one destination and stdin filing, with a finished draft fallback and no alternate route", () => {
    const text = feedbackSkill().replace(/\s+/g, " ");
    expect(text.match(/mike-north\/agentvox/g)).toHaveLength(1);
    expect(text).toContain("gh issue create --repo mike-north/agentvox --title <approved-title> --label <approved-label> --body-file -");
    expect(text).toMatch(/missing.*not signed in.*no access/i);
    expect(text).toMatch(/Do not.*other.*routes/i);
    expect(text).toMatch(/finished title, label and body.*why.*not filed/i);
    expect(text).toMatch(/issue URL.*success/i);
  });

  it("keeps the draft in the terminal during a voiced session", () => {
    const text = feedbackSkill().replace(/\s+/g, " ");
    expect(text).toMatch(/voice-etiquette/);
    expect(text).toMatch(/draft.*terminal.*short spoken line.*ready for review/i);
    expect(text).toMatch(/Do not read.*draft aloud/i);
  });
});
