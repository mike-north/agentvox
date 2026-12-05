/** Attributes observed utterance delays from timing events, without reading conversation text. */
import { optional } from "../util/optional.js";

/** The timing facts emitted by the router or read from an event log. */
export interface TimingEvent {
  readonly kind: string;
  readonly data: unknown;
  readonly run?: string;
  readonly ids?: { readonly request?: string };
  /** The event log flattens the request id instead of retaining `ids`. */
  readonly request?: string;
}

/** An utterance's dominant observed delay. */
export interface UtteranceAttribution {
  readonly utterance: string;
  readonly run?: string;
  readonly cause: "bridge" | "voice" | "work" | "fallback";
  /** The measured interval assigned to the cause; fallback has no separately measured interval. */
  readonly causeDurationMs?: number;
  /** Whether the earlier work was running or waiting when this request joined its queue. */
  readonly workState?: "running" | "queued";
  /** Speech end to stored context, or to request entry when delegated. */
  readonly durationMs: number;
}

/** Reports one cause and measured duration for each completed utterance with sufficient evidence. */
export function attributeUtteranceDelays(events: readonly TimingEvent[]): UtteranceAttribution[] {
  const rows = new Map<string, { utterance: string; run?: string; end?: number; settled?: number; stored?: number; delegated?: number; queued?: number; entered?: number; behindWork?: "running" | "queued"; fallback?: boolean; request?: string }>();
  const fallbackRequests = new Set<string>();
  for (const event of events) {
    const request = event.request ?? event.ids?.request;
    if (event.kind === "request.context-fallback" && request !== undefined) fallbackRequests.add(`${event.run ?? ""}\0${request}`);
    const data = event.data;
    if (!event.kind.startsWith("utterance.") || typeof data !== "object" || data === null || !("utterance" in data) || typeof data.utterance !== "string") continue;
    const utterance = data.utterance;
    const key = `${event.run ?? ""}\0${utterance}`;
    const row = rows.get(key) ?? { utterance, ...optional({ run: event.run }) };
    rows.set(key, row);
    if (event.kind === "utterance.speech-ended" && "endMs" in data && typeof data.endMs === "number") row.end = data.endMs;
    if (!("atMs" in data) || typeof data.atMs !== "number") continue;
    switch (event.kind) {
      case "utterance.settled": row.settled ??= data.atMs; break;
      case "utterance.stored": row.stored ??= data.atMs; break;
      case "utterance.delegated":
        row.delegated ??= data.atMs;
        if (request !== undefined) row.request ??= request;
        break;
      case "utterance.queued":
        row.queued ??= data.atMs;
        if ("behindWork" in data && (data.behindWork === "running" || data.behindWork === "queued")) row.behindWork ??= data.behindWork;
        break;
      case "utterance.fallback": row.fallback = true; break;
      case "utterance.entered": row.entered ??= data.atMs; break;
    }
  }
  const result: UtteranceAttribution[] = [];
  for (const row of rows.values()) {
    if (row.end === undefined || row.settled === undefined) continue;
    const identity = { utterance: row.utterance, ...optional({ run: row.run }) };
    if (row.delegated === undefined && row.stored !== undefined) {
      const durationMs = Math.max(0, row.stored - row.end);
      result.push({ ...identity, cause: "bridge", durationMs, causeDurationMs: durationMs });
      continue;
    }
    if (row.delegated === undefined || row.queued === undefined || row.entered === undefined) continue;
    const durationMs = Math.max(0, row.entered - row.end);
    if (row.fallback === true || (row.request !== undefined && fallbackRequests.has(`${row.run ?? ""}\0${row.request}`))) {
      result.push({ ...identity, cause: "fallback", durationMs });
      continue;
    }
    if (row.stored === undefined) continue;
    const bridge = Math.max(0, row.stored - row.end);
    const voice = Math.max(0, row.delegated - row.stored);
    const work = row.behindWork === undefined ? 0 : Math.max(0, row.entered - row.queued);
    if (bridge >= voice && bridge >= work) result.push({ ...identity, cause: "bridge", durationMs, causeDurationMs: bridge });
    else if (voice >= work) result.push({ ...identity, cause: "voice", durationMs, causeDurationMs: voice });
    else if (row.behindWork !== undefined) result.push({ ...identity, cause: "work", durationMs, causeDurationMs: work, workState: row.behindWork });
  }
  return result;
}

/** Reads a JSONL event log and returns timing results without exposing other event contents. */
export function attributeUtteranceLog(jsonl: string): UtteranceAttribution[] {
  const events: TimingEvent[] = [];
  for (const [index, line] of jsonl.split("\n").entries()) {
    if (line.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      throw new Error(`invalid event JSON at line ${String(index + 1)}`);
    }
    if (typeof value !== "object" || value === null || !("kind" in value) || typeof value.kind !== "string" || !("data" in value)) continue;
    events.push({
      kind: value.kind,
      data: value.data,
      ...("run" in value && typeof value.run === "string" ? { run: value.run } : {}),
      ...("request" in value && typeof value.request === "string" ? { request: value.request } : {}),
    });
  }
  return attributeUtteranceDelays(events);
}
