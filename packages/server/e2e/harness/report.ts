/**
 * The call loop's report: per scenario, its outcome (pass, fail, or unproven: confounded or not
 * exercised), each assertion with its evidence, duration, log excerpts, and in Tier B the call
 * minutes used and scenarios skipped for budget. Rendered as Markdown (for a PR body) and JSON.
 *
 * No reply token reaches a report. The scratch terminal shows the request envelope and the call's
 * start row with their reply tokens, and that text can reach any field: the screen tail, a note,
 * a check's evidence, or the error a failed wait threw with the screen in it. So the report is
 * masked at its sink: the rendered Markdown and JSON as a whole, never field by field, so a field
 * added later is covered too.
 */
import { MASKED_REPLY_TOKEN, REPLY_TOKEN_FRAGMENT_IN_TEXT } from "@agtvox/contracts";
import type { LoggedEvent } from "../../src/observability/events.js";
import { formatMinutes } from "./call-budget.js";
import type { Check, NoVerdict, Tier } from "./scenario.js";

/**
 * A scenario's result as a whole. It passes only when every check that judged the run passed, it
 * stopped on no error and at least one check judged it; a failed check or an error fails it.
 * Otherwise a check that was `confounded` or `not exercised` (see {@link NoVerdict}) leaves the
 * scenario unproven, under that name, never as a pass.
 */
export type ScenarioOutcome = "PASS" | "FAIL" | "CONFOUNDED" | "NOT EXERCISED";

/** The outcome of a scenario that stopped with `error` (null when it did not) after `checks`. */
export function scenarioOutcome(error: string | null, checks: readonly Check[]): ScenarioOutcome {
  const judged = checks.filter((c) => c.noVerdict === undefined);
  if (error !== null || judged.length === 0 || judged.some((c) => !c.ok)) return "FAIL";
  if (checks.some((c) => c.noVerdict === "confounded")) return "CONFOUNDED";
  if (checks.some((c) => c.noVerdict === "not exercised")) return "NOT EXERCISED";
  return "PASS";
}

/** How a check is marked in the report: by its verdict, or by why it gave none. */
function checkMark(check: Check): string {
  const marks: Record<NoVerdict, string> = { "not applicable": "n/a", "not exercised": "not exercised", confounded: "confounded" };
  return check.noVerdict === undefined ? (check.ok ? "pass" : "FAIL") : marks[check.noVerdict];
}

/** Everything the runner learned about one scenario. */
export interface ScenarioResult {
  readonly name: string;
  readonly summary: string;
  readonly tier: Tier;
  /** The scenario's {@link ScenarioOutcome}; `ok` is true exactly when it is "PASS". */
  readonly outcome: ScenarioOutcome;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly checks: readonly Check[];
  /** Why the scenario stopped early, when it did. */
  readonly error: string | null;
  /**
   * How Tier B's per-call cap ended the call, when it did. The cap's end is the run's limit, not
   * the scenario's failure: the scenario passes or fails on its checks and its own error.
   */
  readonly capEnd: string | null;
  readonly notes: readonly string[];
  readonly events: readonly LoggedEvent[];
  /** The last lines of the scratch session's terminal. */
  readonly screenTail: string;
  /** Microphone packets the stand-in received (Tier A only). */
  readonly audio: {
    readonly packets: number;
    readonly bytes: number;
    readonly voiced: number;
    readonly firstPacketMs: number | null;
    readonly firstVoicedMs: number | null;
    readonly leadingSizes?: readonly number[];
    readonly voicedAt?: readonly { readonly index: number; readonly ms: number; readonly bytes: number }[];
  } | null;
}

/** `text` with every reply token masked, keeping only its prefix. */
export function maskReplyTokens(text: string): string {
  return text.replace(REPLY_TOKEN_FRAGMENT_IN_TEXT, () => MASKED_REPLY_TOKEN);
}

/** Event kinds worth quoting in a report: the call's and the request's milestones. */
const EXCERPT_KINDS = /^(session\.bound|voice\.(started|ready|ended|closed|said|trigger|start-failed|error)|request\.|tool\.say\.|call\.(ended|replaced)|hooks\.received)/;

/**
 * Milliseconds of live call, summed over every call the scenario placed: each from its voice
 * session starting to its first end, and a call still up to the last event.
 */
export function callMs(events: readonly LoggedEvent[]): number {
  let total = 0;
  let start: number | null = null;
  for (const e of events) {
    if (e.kind === "voice.started" && start === null) start = Date.parse(e.ts);
    else if ((e.kind === "voice.ended" || e.kind === "voice.closed") && start !== null) {
      total += Date.parse(e.ts) - start;
      start = null;
    }
  }
  const last = events.at(-1);
  if (start !== null && last !== undefined) total += Date.parse(last.ts) - start;
  return total;
}

function excerpt(events: readonly LoggedEvent[]): string[] {
  const t0 = events[0] === undefined ? 0 : Date.parse(events[0].ts);
  return events
    .filter((e) => EXCERPT_KINDS.test(e.kind))
    .slice(0, 40)
    .map((e) => `+${((Date.parse(e.ts) - t0) / 1000).toFixed(1)}s ${e.kind}${e.request === undefined ? "" : ` [${e.request}]`}: ${e.msg}`);
}

/**
 * Renders the run's results. In Tier B, `budgetMinutes` is the run's call-minute budget,
 * `budgetSkips` names scenarios whose capped call could exceed the remaining budget, and
 * `ratePerMinute`, when known, prices the call time.
 */
export function renderReport(run: { tier: Tier; checkout: string; results: readonly ScenarioResult[]; budgetMinutes?: number; budgetSkips?: readonly string[]; ratePerMinute?: number }): {
  markdown: string;
  json: string;
} {
  const lines: string[] = [`# Call loop report: Tier ${run.tier}`, "", `Checkout: \`${run.checkout}\``, "Each scenario's scratch session runs in its own run directory (see its notes).", ""];
  let totalCallMs = 0;
  for (const r of run.results) {
    const minutes = callMs(r.events) / 60_000;
    totalCallMs += callMs(r.events);
    lines.push(`## ${r.name}  ${r.outcome}  (${(r.durationMs / 1000).toFixed(1)} s)`, "", r.summary, "");
    for (const c of r.checks) lines.push(`- [${checkMark(c)}] ${c.name}: ${c.evidence}`);
    if (r.capEnd !== null) lines.push(`- [cap] ${r.capEnd}`);
    if (r.error !== null) lines.push(`- [${r.outcome === "CONFOUNDED" ? "confounded" : "FAIL"}] stopped early: ${r.error}`);
    if (r.audio !== null) {
      lines.push(`- microphone audio at the stand-in: ${String(r.audio.packets)} packets (${String(r.audio.voiced)} voiced), ${String(r.audio.bytes)} bytes`);
      const leading = r.audio.leadingSizes ?? [];
      if (leading.length > 0) lines.push(`- leading packet sizes (bytes): ${leading.slice(0, 20).join(" ")}`);
      const voicedAt = (r.audio.voicedAt ?? []).slice(0, 5);
      if (voicedAt.length > 0) lines.push(`- first voiced packets: ${voicedAt.map((v) => `#${String(v.index)} at ${String(v.ms)} ms (${String(v.bytes)} B)`).join(", ")}`);
    }
    if (run.tier === "B") lines.push(`- call time: ${minutes.toFixed(2)} min`);
    lines.push("", "<details><summary>Notes and log excerpts</summary>", "", "```", ...r.notes, "", ...excerpt(r.events), "```", "", "Scratch terminal (tail):", "", "```", r.screenTail, "```", "", "</details>", "");
  }
  if (run.budgetSkips !== undefined && run.budgetSkips.length > 0) {
    lines.push("## Skipped for budget", "", ...run.budgetSkips.map((name) => `- ${name}`), "");
  }
  if (run.tier === "B") {
    const minutes = totalCallMs / 60_000;
    lines.push(
      `**Call minutes used:** ${minutes.toFixed(2)}` +
        (run.budgetMinutes === undefined ? "" : ` of a ${formatMinutes(run.budgetMinutes)}-minute budget`) +
        (run.ratePerMinute === undefined ? " (no rate given: set VOX_E2E_USD_PER_MINUTE to price it)" : `, about $${(minutes * run.ratePerMinute).toFixed(2)}`),
      "",
    );
  }
  const passed = run.results.filter((r) => r.ok).length;
  lines.push(`**${String(passed)} of ${String(run.results.length)} scenarios passed.**`, "");
  const json = JSON.stringify(
    {
      tier: run.tier,
      checkout: run.checkout,
      budgetMinutes: run.budgetMinutes ?? null,
      budgetSkips: run.budgetSkips,
      callMinutes: totalCallMs / 60_000,
      results: run.results.map((r) => ({ ...r, events: undefined, excerpt: excerpt(r.events) })),
    },
    null,
    2,
  );
  // The sink: whatever any field held, no reply token leaves this function.
  return { markdown: maskReplyTokens(lines.join("\n")), json: maskReplyTokens(json) };
}
