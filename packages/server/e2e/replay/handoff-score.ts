/**
 * Validates blind-judge results and maps anonymized candidate numbers back to presentations.
 * Incomplete, duplicated or unparseable judgments are missing evidence, never a success.
 */
import { z } from "zod";

/** The three possible assessments of a plan against its original spoken request. */
export type Correctness = "correct" | "incorrect" | "indeterminate";
/** A plan's assessment and count of distinct clarifying questions. */
export interface PlanScore { readonly correctness: Correctness; readonly questions: number }

const candidate = z.object({
  candidate: z.number().int().min(1).max(3),
  correctness: z.enum(["correct", "incorrect", "indeterminate"]),
  questions: z.number().int().min(0),
});
const judgment = z.object({ candidates: z.array(candidate).length(3) });

/** Map candidate 1..3 through the private order, or reject any incomplete or invalid result. */
export function scoreJudgment(raw: string, order: readonly number[]): PlanScore[] | null {
  if (order.length !== 3 || new Set(order).size !== 3 || order.some((n) => !Number.isInteger(n) || n < 0 || n > 2)) return null;
  let data: unknown;
  try { data = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "")) as unknown; } catch { return null; }
  const parsed = judgment.safeParse(data);
  if (!parsed.success || new Set(parsed.data.candidates.map((row) => row.candidate)).size !== 3) return null;
  const mapped: (PlanScore | null)[] = [null, null, null];
  for (const row of parsed.data.candidates) {
    const index = order[row.candidate - 1];
    if (index === undefined) return null;
    mapped[index] = { correctness: row.correctness, questions: row.questions };
  }
  return mapped.every((row) => row !== null) ? mapped : null;
}
