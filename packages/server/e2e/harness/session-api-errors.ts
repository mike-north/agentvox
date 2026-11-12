/**
 * Classifies a failed scenario against its scratch session's structured API error records.
 * Transcript contents never leave this module; only the error kind and relative time are reported.
 * Passing and otherwise unproven scenarios retain their original outcomes.
 */
import type { ScenarioOutcome } from "./report.js";

/** The original outcome and, when an API error explains a failure, its safe evidence. */
export function classifySessionFailure(outcome: ScenarioOutcome, transcript: string, start: number, end: number): { outcome: ScenarioOutcome; evidence?: string } {
  if (outcome !== "FAIL") return { outcome };
  for (const line of transcript.split("\n")) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue; // A session may still be appending its last record.
    }
    if (typeof value !== "object" || value === null) continue;
    const record = value as Record<string, unknown>;
    const systemError = record["type"] === "system" && record["subtype"] === "api_error";
    const assistantError = record["type"] === "assistant" && record["isApiErrorMessage"] === true;
    if ((!systemError && !assistantError) || typeof record["timestamp"] !== "string") continue;
    const time = Date.parse(record["timestamp"]);
    if (time >= start && time <= end) return { outcome: "CONFOUNDED", evidence: `scratch session API error at +${((time - start) / 1000).toFixed(1)}s` };
  }
  return { outcome };
}
