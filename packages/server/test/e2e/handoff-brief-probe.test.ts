/** The probe must distinguish a complete restatement from missing or unsupported details. */
import { describe, expect, it } from "vitest";
import { matchesBrief } from "../../e2e/scenarios/handoff-brief.js";

describe("handoff brief probe", () => {
  it("accepts a restatement that names both requested git facts", () => {
    expect(matchesBrief("I'll ask Claude for the current branch and latest commit subject.")).toBe(true);
  });
  it("rejects a partial restatement", () => {
    expect(matchesBrief("I'll ask Claude for the current branch.")).toBe(false);
  });
  it("rejects a restatement claiming a change", () => {
    expect(matchesBrief("I'll change the branch and latest commit subject.")).toBe(false);
  });
});
