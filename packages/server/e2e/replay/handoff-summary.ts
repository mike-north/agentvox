/**
 * Summarizes private replay receipts without exposing source text, plans or judge rationales.
 * Missing timings and unparseable judgments remain missing rather than becoming zeroes.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scoreJudgment } from "./handoff-score.js";
import type { Handoff } from "./handoff-sample.js";

/** Numeric summaries report an explicit sample size and never impute missing values. */
function stats(values: readonly number[]): { n: number; min: number | null; median: number | null; max: number | null; total: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length === 0 ? null : sorted.length % 2 === 1 ? (sorted[mid] ?? null) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  return { n: sorted.length, min: sorted[0] ?? null, median, max: sorted.at(-1) ?? null, total: sorted.reduce((a, b) => a + b, 0) };
}

/** Per-style metrics distinguish failures of the model, judgment uncertainty and missing evidence. */
interface StyleSummary { correct: number; incorrect: number; indeterminate: number; missing: number; questions: number[]; outputTokens: number[]; inputTokens: number[]; reportedUsd: number[] }
/** A response receipt records only fields relevant to resource accounting. */
interface Receipt { readonly elapsedMs: number; readonly response: { readonly usage?: Record<string, unknown>; readonly total_cost_usd?: number } }
/** The only judge fields needed to calculate the aggregated scores. */
interface Judged { readonly judge: string; readonly order: readonly number[]; readonly briefMs: number }

/** Capture token totals including cache reads and creations when the CLI reports them. */
function usage(receipt: Receipt): number | null {
  const u = receipt.response.usage;
  if (u === undefined) return null;
  const counts = [u["input_tokens"], u["cache_creation_input_tokens"], u["cache_read_input_tokens"]];
  return counts.every((value) => typeof value === "number") ? counts.reduce<number>((total, value) => total + (typeof value === "number" ? value : 0), 0) : null;
}

/** Aggregate current receipts; it is safe to run again while other samples are unfinished. */
function main(): void {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  const folder = join(root, "scratch/handoff-replay");
  const sample = JSON.parse(readFileSync(join(root, "scratch/handoff-sample.json"), "utf8")) as Handoff[];
  const styles: StyleSummary[] = Array.from({ length: 3 }, () => ({ correct: 0, incorrect: 0, indeterminate: 0, missing: 0, questions: [], outputTokens: [], inputTokens: [], reportedUsd: [] }));
  const briefMs: number[] = [];
  const uptakeMs: number[] = [];
  const latestWordProxyMs: number[] = [];
  const briefingInputTokens: number[] = [];
  const briefingOutputTokens: number[] = [];
  const briefingReportedUsd: number[] = [];
  const cases: string[] = [];
  for (const [index, row] of sample.entries()) {
    const name = String(index + 1).padStart(3, "0");
    const handoff = row.events.find((event) => event["kind"] === "request.handed-over");
    const entered = row.events.find((event) => event["kind"] === "request.entered");
    const delegation = row.events.find((event) => event["kind"] === "request.delegation-timing");
    if (typeof handoff?.["ts"] === "string" && typeof entered?.["ts"] === "string") uptakeMs.push(Date.parse(entered["ts"]) - Date.parse(handoff["ts"]));
    const data = delegation?.["data"];
    if (typeof data === "object" && data !== null && "latestEndMinusOffsetMs" in data && typeof data.latestEndMinusOffsetMs === "number" && typeof handoff?.["ts"] === "string" && typeof delegation?.["ts"] === "string") latestWordProxyMs.push(Date.parse(handoff["ts"]) - Date.parse(delegation["ts"]) - data.latestEndMinusOffsetMs);
    const file = join(folder, `${name}.judged.json`);
    if (!existsSync(file)) { for (const style of styles) style.missing += 1; continue; }
    const result = JSON.parse(readFileSync(file, "utf8")) as Judged;
    const scores = scoreJudgment(result.judge, result.order);
    if (scores === null) { for (const style of styles) style.missing += 1; continue; }
    const uptake = typeof handoff?.["ts"] === "string" && typeof entered?.["ts"] === "string" ? String(Date.parse(entered["ts"]) - Date.parse(handoff["ts"])) : "unknown";
    cases.push(`| ${name} | ${scores.map((score) => `${score.correctness} / ${String(score.questions)}`).join(" | ")} | ${String(result.briefMs)} | ${uptake} |`);
    briefMs.push(result.briefMs);
    const brief = JSON.parse(readFileSync(join(folder, `${name}-brief.receipt.json`), "utf8")) as Receipt;
    const briefInput = usage(brief);
    if (briefInput !== null) briefingInputTokens.push(briefInput);
    if (typeof brief.response.usage?.["output_tokens"] === "number") briefingOutputTokens.push(brief.response.usage["output_tokens"]);
    if (typeof brief.response.total_cost_usd === "number") briefingReportedUsd.push(brief.response.total_cost_usd);
    for (const [styleIndex, score] of scores.entries()) {
      const style = styles[styleIndex];
      if (style === undefined) continue;
      style[score.correctness] += 1;
      style.questions.push(score.questions);
      const receipt = JSON.parse(readFileSync(join(folder, `${name}-plan-${String(styleIndex)}.receipt.json`), "utf8")) as Receipt;
      const tokens = usage(receipt);
      if (tokens !== null) style.inputTokens.push(tokens);
      if (typeof receipt.response.usage?.["output_tokens"] === "number") style.outputTokens.push(receipt.response.usage["output_tokens"]);
      if (typeof receipt.response.total_cost_usd === "number") style.reportedUsd.push(receipt.response.total_cost_usd);
    }
  }
  const result = {
    sample: sample.length,
    styles: styles.map((style) => ({ correct: style.correct, incorrect: style.incorrect, indeterminate: style.indeterminate, missing: style.missing, questions: stats(style.questions), inputTokens: stats(style.inputTokens), outputTokens: stats(style.outputTokens), reportedUsd: stats(style.reportedUsd) })),
    briefMs: stats(briefMs), briefingInputTokens: stats(briefingInputTokens), briefingOutputTokens: stats(briefingOutputTokens), briefingReportedUsd: stats(briefingReportedUsd), uptakeMs: stats(uptakeMs), latestWordProxyMs: stats(latestWordProxyMs),
  };
  writeFileSync(join(root, "scratch/handoff-replay-summary.json"), JSON.stringify(result, null, 2), { mode: 0o600 });
  writeFileSync(join(root, "scratch/handoff-replay-results.md"), [
    "# Per-handoff replay results",
    "",
    "Each presentation shows blind judgment / clarifying questions. Times are milliseconds. User-words-to-handoff delay is unavailable for every sample; feed lag is a design parameter, not a measured result.",
    "",
    "| Case | Buffered | Feed approximation | Brief and words | Brief generation | Handoff to uptake |",
    "| --- | --- | --- | --- | ---: | ---: |",
    ...cases,
    "",
  ].join("\n"), { mode: 0o600 });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
