/** Scores must be complete and mapped through the blind permutation without guessing. */
import { describe, expect, it } from "vitest";
import { scoreJudgment } from "../../e2e/replay/handoff-score.js";

describe("blind replay judgments", () => {
  it("maps shuffled candidate judgments back to the three presentations", () => {
    const judgment = JSON.stringify({ candidates: [
      { candidate: 1, correctness: "correct", questions: 0 },
      { candidate: 2, correctness: "incorrect", questions: 2 },
      { candidate: 3, correctness: "indeterminate", questions: 1 },
    ] });
    expect(scoreJudgment(judgment, [2, 0, 1])).toEqual([
      { correctness: "incorrect", questions: 2 }, { correctness: "indeterminate", questions: 1 }, { correctness: "correct", questions: 0 },
    ]);
  });
  it("rejects malformed or incomplete judgments instead of counting a pass", () => {
    expect(scoreJudgment('{"candidates":[]}', [0, 1, 2])).toBeNull();
    expect(scoreJudgment("not json", [0, 1, 2])).toBeNull();
    expect(scoreJudgment('{"candidates":[]}', [0, 0, 2])).toBeNull();
  });
});
