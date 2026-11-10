/**
 * The call loop's report: per scenario, pass or fail, each assertion with its evidence, duration,
 * log excerpts, and in Tier B the call minutes used. Rendered as Markdown (for a PR body) and JSON.
 *
 * Excerpts come from the bridge's event log, which is already redacted at its sink. The scratch
 * terminal's screen and the run's notes are not, and the terminal shows the request envelope with
 * its reply token, so every reply token in them is masked before it reaches the report.
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { Check, Tier } from "./scenario.js";

/** Everything the runner learned about one scenario. */
export interface ScenarioResult {
  readonly name: string;
  readonly summary: string;
  readonly tier: Tier;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly checks: readonly Check[];
  /** Why the scenario stopped early, when it did. */
  readonly error: string | null;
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

/** A reply token as the bridge mints them; see `run-checks.ts`. */
const REPLY_TOKEN = /vrt_[A-Za-z0-9_-]+/g;

/** `text` with every reply token masked, keeping only its prefix. */
export function maskReplyTokens(text: string): string {
  return text.replace(REPLY_TOKEN, "vrt_…");
}

/** Event kinds worth quoting in a report: the call's and the request's milestones. */
const EXCERPT_KINDS = /^(session\.bound|voice\.(started|ready|ended|closed|said|trigger|start-failed|error)|request\.|tool\.say\.|call\.(ended|replaced)|hooks\.received)/;

/** Milliseconds of live call: from the voice session starting to its end, or the last event. */
export function callMs(events: readonly LoggedEvent[]): number {
  const start = events.find((e) => e.kind === "voice.started");
  if (start === undefined) return 0;
  const end = events.find((e) => e.kind === "voice.ended" || e.kind === "voice.closed") ?? events[events.length - 1];
  return end === undefined ? 0 : Date.parse(end.ts) - Date.parse(start.ts);
}

function excerpt(events: readonly LoggedEvent[]): string[] {
  const t0 = events[0] === undefined ? 0 : Date.parse(events[0].ts);
  return events
    .filter((e) => EXCERPT_KINDS.test(e.kind))
    .slice(0, 40)
    .map((e) => `+${((Date.parse(e.ts) - t0) / 1000).toFixed(1)}s ${e.kind}${e.request === undefined ? "" : ` [${e.request}]`}: ${e.msg}`);
}

/**
 * Renders the run's results. In Tier B, `budgetMinutes` is the run's call-minute budget and
 * `ratePerMinute`, when known, prices the call time.
 */
export function renderReport(run: { tier: Tier; checkout: string; results: readonly ScenarioResult[]; budgetMinutes?: number; ratePerMinute?: number }): {
  markdown: string;
  json: string;
} {
  const lines: string[] = [`# Call loop report: Tier ${run.tier}`, "", `Checkout: \`${run.checkout}\``, "Each scenario's scratch session runs in its own run directory (see its notes).", ""];
  let totalCallMs = 0;
  for (const r of run.results) {
    const minutes = callMs(r.events) / 60_000;
    totalCallMs += callMs(r.events);
    lines.push(`## ${r.name}  ${r.ok ? "PASS" : "FAIL"}  (${(r.durationMs / 1000).toFixed(1)} s)`, "", r.summary, "");
    for (const c of r.checks) lines.push(`- [${c.ok ? "pass" : "FAIL"}] ${c.name}: ${c.evidence}`);
    if (r.error !== null) lines.push(`- [FAIL] stopped early: ${r.error}`);
    if (r.audio !== null) {
      lines.push(`- microphone audio at the stand-in: ${String(r.audio.packets)} packets (${String(r.audio.voiced)} voiced), ${String(r.audio.bytes)} bytes`);
      const leading = r.audio.leadingSizes ?? [];
      if (leading.length > 0) lines.push(`- leading packet sizes (bytes): ${leading.slice(0, 20).join(" ")}`);
      const voicedAt = (r.audio.voicedAt ?? []).slice(0, 5);
      if (voicedAt.length > 0) lines.push(`- first voiced packets: ${voicedAt.map((v) => `#${String(v.index)} at ${String(v.ms)} ms (${String(v.bytes)} B)`).join(", ")}`);
    }
    if (run.tier === "B") lines.push(`- call time: ${minutes.toFixed(2)} min`);
    lines.push("", "<details><summary>Notes and log excerpts</summary>", "", "```", ...r.notes.map(maskReplyTokens), "", ...excerpt(r.events), "```", "", "Scratch terminal (tail):", "", "```", maskReplyTokens(r.screenTail), "```", "", "</details>", "");
  }
  if (run.tier === "B") {
    const minutes = totalCallMs / 60_000;
    lines.push(
      `**Call minutes used:** ${minutes.toFixed(2)}` +
        (run.budgetMinutes === undefined ? "" : ` of a ${run.budgetMinutes.toFixed(1)}-minute budget`) +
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
      callMinutes: totalCallMs / 60_000,
      results: run.results.map((r) => ({ ...r, notes: r.notes.map(maskReplyTokens), screenTail: maskReplyTokens(r.screenTail), events: undefined, excerpt: excerpt(r.events) })),
    },
    null,
    2,
  );
  return { markdown: lines.join("\n"), json };
}
