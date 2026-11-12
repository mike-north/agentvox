/**
 * Selects a reproducible, length-stratified set of local handoffs. Source text is read only at
 * runtime and written only to the private scratch output; the terminal receives counts alone.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The metadata needed to stratify without examining the contents of the request. */
export interface SampleKey { readonly id: string; readonly day: string; readonly length: number }
/** One local request and the timing metadata joined to it. */
export interface Handoff extends SampleKey { readonly envelope: string; readonly events: readonly Record<string, unknown>[] }

/** An object at an untrusted JSON boundary. */
function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null;
}

/** Samples proportional to each day's population and across its range of lengths. */
export function selectSample<T extends SampleKey>(records: readonly T[], limit: number): T[] {
  const days = new Map<string, T[]>();
  for (const row of records) days.set(row.day, [...(days.get(row.day) ?? []), row]);
  for (const rows of days.values()) rows.sort((a, b) => a.length - b.length || a.id.localeCompare(b.id));
  const names = [...days.keys()].sort();
  const quotas = new Map(names.map((day) => [day, 0]));
  for (let count = 0; count < Math.min(limit, records.length); count += 1) {
    const eligible = names.filter((day) => (quotas.get(day) ?? 0) < (days.get(day)?.length ?? 0));
    eligible.sort((a, b) => (quotas.get(a) ?? 0) / (days.get(a)?.length ?? 1) - (quotas.get(b) ?? 0) / (days.get(b)?.length ?? 1) || a.localeCompare(b));
    const day = eligible[0];
    if (day !== undefined) quotas.set(day, (quotas.get(day) ?? 0) + 1);
  }
  return names.flatMap((day) => {
    const rows = days.get(day) ?? [];
    const count = quotas.get(day) ?? 0;
    return Array.from({ length: count }, (_, i) => rows[Math.round(i * (rows.length - 1) / Math.max(1, count - 1))]).filter((row): row is T => row !== undefined);
  });
}

/** Joins complete request envelopes to handoff events, once per request identifier. */
export function collect(transcripts: readonly unknown[], eventRows: readonly unknown[]): Handoff[] {
  const requests = new Map<string, string>();
  for (const value of transcripts) {
    const row = object(value);
    const message = object(row?.["message"]);
    if (row?.["type"] !== "user") continue;
    const content = message?.["content"];
    const parts: readonly unknown[] = typeof content === "string" ? [content] : Array.isArray(content) ? content : [];
    for (const part of parts) {
      const text = typeof part === "string" ? part : object(part)?.["text"];
      if (typeof text !== "string") continue;
      const id = /^\[agentvox · request ([^\]]+)\]/u.exec(text)?.[1];
      if (id !== undefined && !requests.has(id)) requests.set(id, text);
    }
  }
  const events = new Map<string, Record<string, unknown>[]>();
  for (const value of eventRows) {
    const row = object(value);
    if (typeof row?.["request"] !== "string" || !requests.has(row["request"])) continue;
    const selected = Object.fromEntries(["kind", "ts", "data", "durMs"].map((key) => [key, row[key]]));
    events.set(row["request"], [...(events.get(row["request"]) ?? []), selected]);
  }
  return [...requests.entries()].flatMap(([id, envelope]) => {
    const matching = events.get(id) ?? [];
    const handoff = matching.find((event) => event["kind"] === "request.handed-over");
    return typeof handoff?.["ts"] === "string" ? [{ id, day: handoff["ts"].slice(0, 10), envelope, events: matching, length: envelope.length }] : [];
  });
}

/** Parse complete JSON lines, leaving malformed log tails out of the sample. */
function readLines(paths: readonly string[]): unknown[] {
  return paths.flatMap((path) => readFileSync(path, "utf8").split("\n").flatMap((line): unknown[] => {
    try { return [JSON.parse(line) as unknown]; } catch { return []; }
  }));
}

/** Discover only the named local sources; an absent directory contributes no records. */
function paths(dir: string, pattern: RegExp): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((name) => pattern.test(name)).sort().map((name) => join(dir, name)) : [];
}

/** Source directories and sample size are chosen by the caller, never by a machine-specific default. */
export function sampleInputs(env: NodeJS.ProcessEnv): { readonly transcripts: string; readonly events: string; readonly limit: number } {
  const transcripts = env["VOX_REPLAY_TRANSCRIPTS"];
  const events = env["VOX_REPLAY_EVENTS"];
  const limitText = env["VOX_REPLAY_LIMIT"];
  const limit = Number(limitText);
  if (!transcripts || !events || !limitText || !Number.isSafeInteger(limit) || limit <= 0) throw new Error("set both source directories and a positive sample size");
  return { transcripts, events, limit };
}

/** The CLI emits counts only; raw material stays in an owner-only ignored file. */
function main(): void {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  const directory = join(root, "scratch");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const input = sampleInputs(process.env);
  const handoffs = collect(readLines(paths(input.transcripts, /\.jsonl$/u)), readLines(paths(input.events, /^bridge-.*\.jsonl$/u)));
  const sample = selectSample(handoffs, input.limit);
  const output = join(directory, "handoff-sample.json");
  writeFileSync(output, JSON.stringify(sample, null, 2), { mode: 0o600 });
  chmodSync(output, 0o600);
  const count = (rows: readonly SampleKey[]): Record<string, number> => Object.fromEntries([...new Set(rows.map((row) => row.day))].sort().map((day) => [day, rows.filter((row) => row.day === day).length]));
  process.stdout.write(`${JSON.stringify({ joined: handoffs.length, availableByDay: count(handoffs), sampled: sample.length, sampleByDay: count(sample) })}\n`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
