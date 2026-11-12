/**
 * Persists per-call summaries without retaining event messages or transcript data. The sink writes
 * in the background, and a later request outcome revises an ended call's summary. Event files are
 * the source of truth and can regenerate these derived files.
 */
import { createHash } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDir, PRIVATE_FILE_MODE } from "../private-files.js";
import { summarizeCall } from "./call-summary.js";
import type { EventKind, LoggedEvent } from "./events.js";

/** Only these event facts contribute to a summary; event messages never enter the sink. */
const KINDS = new Set<EventKind>(["voice.started", "voice.ended", "call.summary-coverage", "call.ended", "call.replaced", "call.moved-to-phone", "bridge.stopped", "request.queued", "request.handed-over", "request.post-failed", "request.reply-voiced", "request.notice-issued", "request.turn-ended", "request.stopped-following", "request.repeated", "session.prompt-submitted", "hooks.received", "interrupt.sent", "permission.resolved", "permission.observed", "permission.terminal-outcome"]);

/** Copies only closed, documented values used by the derivation. */
function facts(event: LoggedEvent): LoggedEvent | null {
  if (!KINDS.has(event.kind)) return null;
  const data: Record<string, unknown> = {};
  if (typeof event.data === "object" && event.data !== null) {
    for (const key of ["by", "behavior", "summary", "spoken", "outcome", "reason", "bound"] as const) {
      const value: unknown = Reflect.get(event.data, key);
      if (typeof value === "boolean" || (typeof value === "string" && ["page", "phone", "terminal", "agent", "page-lost", "phone-link-failed", "allow", "deny", "silent", "spoken", "approved", "not-run", "disconnected", "expired", "connection_lost"].includes(value))) data[key] = value;
    }
  }
  return { v: 1, ts: event.ts, seq: event.seq, run: event.run, level: event.level, src: event.src, kind: event.kind, msg: "", data,
    ...(event.call === undefined ? {} : { call: event.call }), ...(event.request === undefined ? {} : { request: event.request }), ...(event.permission === undefined ? {} : { permission: event.permission }) };
}

/** A non-blocking sink for one bridge run; write failures do not affect the call. */
export class CallSummarySink {
  readonly #dir: string;
  readonly #events: LoggedEvent[] = [];
  readonly #calls = new Map<string, { run: string; call: string; ended: boolean }>();
  #pending: Promise<void> = Promise.resolve();
  #writeErrors = 0;
  constructor(dir: string) { this.#dir = dir; }
  /** How many summary writes failed. */
  get writeErrors(): number { return this.#writeErrors; }
  /** Records a safe projection and schedules updated summaries for ended calls. */
  record(event: LoggedEvent): void {
    const safe = facts(event);
    if (safe === null) return;
    this.#events.push(safe);
    if (safe.call !== undefined && safe.kind === "voice.started") this.#calls.set(`${safe.run}\0${safe.call}`, { run: safe.run, call: safe.call, ended: false });
    if (safe.call !== undefined && safe.kind === "voice.ended") {
      const call = this.#calls.get(`${safe.run}\0${safe.call}`);
      if (call !== undefined) call.ended = true;
    }
    for (const call of this.#calls.values()) {
      if (!call.ended || call.run !== safe.run) continue;
      if (safe.call !== call.call && safe.kind !== "bridge.stopped") {
        const isOutcome = safe.kind === "request.handed-over" || safe.kind === "request.post-failed" || safe.kind === "request.reply-voiced" || safe.kind === "request.notice-issued" || safe.kind === "request.turn-ended" || safe.kind === "request.stopped-following";
        if (!isOutcome || safe.request === undefined || !this.#events.some((e) => e.run === call.run && e.call === call.call && (e.kind === "request.queued" || e.kind === "request.handed-over") && e.request === safe.request)) continue;
      }
      const summary = summarizeCall(this.#events, call.run, call.call);
      const name = createHash("sha256").update(`${call.run}\0${call.call}`).digest("hex");
      const path = join(this.#dir, `${name}.json`);
      this.#pending = this.#pending.then(async () => {
        ensurePrivateDir(this.#dir, { narrowExisting: true });
        const temporary = `${path}.tmp`;
        await writeFile(temporary, `${JSON.stringify(summary)}\n`, { encoding: "utf8", mode: PRIVATE_FILE_MODE });
        await rename(temporary, path);
      }).catch(() => { this.#writeErrors += 1; });
    }
  }
  /** Waits for writes already scheduled. */
  async flush(): Promise<void> { await this.#pending; }
}
