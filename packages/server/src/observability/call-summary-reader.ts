/**
 * Reads local event files to derive call summaries over UTC days, including later request outcomes.
 * It reports aggregate facts only; transcript and message fields never appear in the result. Missing
 * coverage and damaged or discontinuous records are distinct from zero.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { summarizeCall, type CallFlag } from "./call-summary.js";
import type { EventKind, LoggedEvent } from "./events.js";

/** Event files, including rotations; derived summary files are never input. */
const FILE = /^bridge-\d{4}-\d{2}-\d{2}(?:-\d+)?\.jsonl$/;
/** The envelope must be well formed before a line can contribute evidence. */
const lineSchema = z.object({ v: z.literal(1), ts: z.iso.datetime(), seq: z.number().int().positive(), run: z.string().min(1), kind: z.string(), call: z.string().optional(), request: z.string().optional(), permission: z.string().optional(), data: z.unknown() });
/** The event facts relevant to this reader; other kinds still count for sequence continuity. */
const kinds = ["voice.started", "voice.ended", "call.summary-coverage", "call.ended", "call.replaced", "call.moved-to-phone", "bridge.stopped", "request.queued", "request.handed-over", "request.post-failed", "request.reply-voiced", "request.notice-issued", "request.turn-ended", "request.stopped-following", "request.repeated", "session.prompt-submitted", "hooks.received", "interrupt.sent", "permission.resolved", "permission.observed", "permission.terminal-outcome"] as const satisfies readonly EventKind[];
/** Narrows untrusted event names to the facts understood by this reader. */
const kindSchema = z.enum(kinds);

/** An aggregate of known facts; null is a count the records cannot establish. */
export interface CallSpan {
  readonly calls: number;
  readonly unresolved: number;
  readonly incomplete: boolean;
  readonly requests: { readonly handedOver: number | null; readonly spoken: number | null; readonly noticeIssued: number | null; readonly lost: number | null; readonly open: number | null; readonly handoverPending: number | null };
  readonly typedTurns: number | null;
  readonly voiceTurns: number | null;
  readonly typedShare: number | null;
  /** A total is unknown when the records do not cover every call. */
  readonly flags: Readonly<Record<CallFlag, number | null>>;
  /** Observed signals remain useful even when their total is unknown. */
  readonly observedFlags: Readonly<Record<CallFlag, number>>;
  /** Identifies calls with observed flags without exposing event text. */
  readonly flaggedCalls: readonly { readonly run: string; readonly call: string; readonly startedAt: string; readonly flags: readonly CallFlag[] }[];
}

/** Reads every retained event file so a selected call can acquire later outcomes. */
export async function readCallSpan(dir: string, from: string, through: string): Promise<CallSpan> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(through) || Number.isNaN(Date.parse(`${from}T00:00:00Z`)) || Number.isNaN(Date.parse(`${through}T00:00:00Z`)) || from > through) throw new Error("invalid date span");
  const files = (await readdir(dir)).filter((name) => FILE.test(name)).sort();
  const events: LoggedEvent[] = [];
  const sequences = new Map<string, number[]>();
  let incomplete = files.length === 0;
  for (const name of files) {
    const contents = await readFile(join(dir, name), "utf8");
    for (const line of contents.split("\n")) {
      if (line === "") continue;
      let value: unknown;
      try { value = JSON.parse(line); } catch { incomplete = true; continue; }
      const parsed = lineSchema.safeParse(value);
      if (!parsed.success) { incomplete = true; continue; }
      const item = parsed.data;
      const seq = sequences.get(item.run) ?? [];
      seq.push(item.seq);
      sequences.set(item.run, seq);
      const kind = kindSchema.safeParse(item.kind);
      if (!kind.success) continue;
      events.push({ v: 1, ts: item.ts, seq: item.seq, run: item.run, level: "debug", src: "bridge", kind: kind.data, msg: "", data: item.data,
        ...(item.call === undefined ? {} : { call: item.call }), ...(item.request === undefined ? {} : { request: item.request }), ...(item.permission === undefined ? {} : { permission: item.permission }) });
    }
  }
  for (const seq of sequences.values()) {
    seq.sort((a, b) => a - b);
    if (seq.some((n, index) => n !== index + 1)) incomplete = true;
  }
  const starts = events.filter((e) => e.kind === "voice.started" && e.call !== undefined && e.ts.slice(0, 10) >= from && e.ts.slice(0, 10) <= through);
  const summaries = starts.flatMap((e) => e.call === undefined ? [] : [summarizeCall(events, e.run, e.call)]);
  const requestsKnown = summaries.every((s) => s.requests.handedOver !== null && s.requests.spoken !== null && s.requests.lost !== null && s.requests.noticeIssued !== null && s.requests.open !== null && s.requests.handoverPending !== null);
  const turnsKnown = summaries.every((s) => s.typedTurns !== null && s.voiceTurns !== null);
  const typed = summaries.reduce((n, s) => n + (s.typedTurns ?? 0), 0);
  const voice = summaries.reduce((n, s) => n + (s.voiceTurns ?? 0), 0);
  const observedFlags: Record<CallFlag, number> = { "request-lost": 0, "call-dropped": 0, "typed-turn": 0, "possibly-unmeant-action": 0 };
  for (const summary of summaries) for (const flag of summary.flags) observedFlags[flag] += 1;
  const flags: Record<CallFlag, number | null> = {
    "request-lost": !incomplete && requestsKnown ? observedFlags["request-lost"] : null,
    "call-dropped": !incomplete && summaries.every((s) => s.drop !== null) ? observedFlags["call-dropped"] : null,
    "typed-turn": !incomplete && turnsKnown ? observedFlags["typed-turn"] : null,
    "possibly-unmeant-action": !incomplete && requestsKnown ? observedFlags["possibly-unmeant-action"] : null,
  };
  return {
    calls: summaries.length, unresolved: summaries.filter((s) => s.status === "unresolved" || (s.requests.open ?? 1) > 0 || (s.requests.handoverPending ?? 1) > 0).length, incomplete,
    requests: { handedOver: requestsKnown ? summaries.reduce((n, s) => n + (s.requests.handedOver ?? 0), 0) : null, spoken: requestsKnown ? summaries.reduce((n, s) => n + (s.requests.spoken ?? 0), 0) : null, noticeIssued: requestsKnown ? summaries.reduce((n, s) => n + (s.requests.noticeIssued ?? 0), 0) : null, lost: requestsKnown ? summaries.reduce((n, s) => n + (s.requests.lost ?? 0), 0) : null, open: requestsKnown ? summaries.reduce((n, s) => n + (s.requests.open ?? 0), 0) : null, handoverPending: requestsKnown ? summaries.reduce((n, s) => n + (s.requests.handoverPending ?? 0), 0) : null },
    typedTurns: turnsKnown ? typed : null, voiceTurns: turnsKnown ? voice : null, typedShare: turnsKnown && typed + voice > 0 ? typed / (typed + voice) : null, flags, observedFlags,
    flaggedCalls: summaries.filter((summary) => summary.flags.length > 0).map(({ run, call, startedAt, flags: codes }) => ({ run, call, startedAt, flags: codes })),
  };
}
