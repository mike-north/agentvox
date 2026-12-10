/**
 * Persists per-call summaries without retaining event messages or transcript data. Each live or
 * unresolved call owns only the facts needed for its summary; final calls leave memory once their
 * write is scheduled. Event files remain the source of truth for re-derivation. Temporary files
 * are created exclusively without following links before an atomic rename.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { callStandbySavingsSchema } from "@agtvox/contracts";
import { ensurePrivateDir, PRIVATE_FILE_MODE } from "../private-files.js";
import { endsCall, startsCall, summarizeCall } from "./call-summary.js";
import type { EventKind, LoggedEvent } from "./events.js";

/** Only these event facts contribute to a summary; event messages never enter the sink. */
const KINDS = new Set<EventKind>(["voice.started", "voice.ended", "call.standby-savings", "call.summary-coverage", "call.ended", "call.replaced", "call.moved-to-phone", "bridge.stopped", "request.queued", "request.handed-over", "request.post-failed", "request.reply-voiced", "request.notice-issued", "request.turn-ended", "request.stopped-following", "request.repeated", "session.prompt-submitted", "hooks.received", "interrupt.sent", "permission.resolved", "permission.observed", "permission.terminal-outcome"]);
/** Outcomes that can arrive after the call, joined to the call that claimed the request. */
const REQUEST_OUTCOMES = new Set<EventKind>(["request.handed-over", "request.post-failed", "request.reply-voiced", "request.notice-issued", "request.turn-ended", "request.stopped-following"]);

/** Copies only closed, documented values used by the derivation. */
function facts(event: LoggedEvent): LoggedEvent | null {
  if (!KINDS.has(event.kind)) return null;
  const data: Record<string, unknown> = {};
  if (event.kind === "call.standby-savings") {
    const parsed = callStandbySavingsSchema.safeParse(event.data);
    if (parsed.success) Object.assign(data, parsed.data);
  }
  if (typeof event.data === "object" && event.data !== null) {
    for (const key of ["by", "behavior", "summary", "spoken", "outcome", "reason", "bound", "rejoined", "continuing", "endsRetainedCall"] as const) {
      const value: unknown = Reflect.get(event.data, key);
      if (typeof value === "boolean" || (typeof value === "string" && ["page", "phone", "terminal", "agent", "ended-from-laptop", "page-lost", "phone-link-failed", "phone-rejoin-expired", "allow", "deny", "silent", "spoken", "approved", "not-run", "disconnected", "expired", "connection_lost"].includes(value))) data[key] = value;
    }
  }
  return { v: 1, ts: event.ts, seq: event.seq, run: event.run, level: event.level, src: event.src, kind: event.kind, msg: "", data,
    ...(event.call === undefined ? {} : { call: event.call }), ...(event.request === undefined ? {} : { request: event.request }), ...(event.permission === undefined ? {} : { permission: event.permission }) };
}

/** One call's safe evidence, retained while its request outcomes can still change. */
interface TrackedCall {
  readonly run: string;
  readonly call: string;
  readonly events: LoggedEvent[];
  readonly requests: Set<string>;
  ended: boolean;
  boundHookSeen: boolean;
}

/** Controls how a sink chooses distinct temporary names for summary writes. */
interface CallSummarySinkOptions {
  /** Supplies 16 lowercase hex digits for each write; defaults to cryptographically random bytes. */
  readonly temporarySuffix?: () => string;
}

/** A non-blocking sink for one bridge run; write failures do not affect the call. */
export class CallSummarySink {
  readonly #dir: string;
  readonly #temporarySuffix: () => string;
  readonly #calls = new Map<string, TrackedCall>();
  #pending: Promise<void> = Promise.resolve();
  #writeErrors = 0;
  constructor(dir: string, options: CallSummarySinkOptions = {}) {
    this.#dir = dir;
    this.#temporarySuffix = options.temporarySuffix ?? (() => randomBytes(8).toString("hex"));
  }
  /** How many summary writes failed. */
  get writeErrors(): number { return this.#writeErrors; }
  /** The number of projected events retained by unresolved calls. */
  get retainedEventCount(): number {
    return [...this.#calls.values()].reduce((sum, call) => sum + call.events.length, 0);
  }
  /** Records relevant facts and schedules updated summaries for ended calls. */
  record(event: LoggedEvent): void {
    const safe = facts(event);
    if (safe === null) return;
    const key = safe.call === undefined ? null : `${safe.run}\0${safe.call}`;
    if (key !== null && safe.call !== undefined && startsCall(safe)) {
      this.#calls.set(key, { run: safe.run, call: safe.call, events: [], requests: new Set(), ended: false, boundHookSeen: false });
    }
    const targets = new Set<TrackedCall>();
    const own = key === null ? undefined : this.#calls.get(key);
    if (own !== undefined) targets.add(own);
    if (safe.kind === "bridge.stopped") {
      for (const call of this.#calls.values()) if (call.run === safe.run) targets.add(call);
    } else if (safe.request !== undefined && REQUEST_OUTCOMES.has(safe.kind)) {
      for (const call of this.#calls.values()) if (call.run === safe.run && call.requests.has(safe.request)) targets.add(call);
    }
    for (const call of targets) {
      if (safe.kind === "hooks.received") {
        if (safe.data === null || typeof safe.data !== "object" || Reflect.get(safe.data, "bound") !== true || call.boundHookSeen) continue;
        call.boundHookSeen = true;
      }
      call.events.push(safe);
      if (safe.request !== undefined && safe.call === call.call && (safe.kind === "request.queued" || safe.kind === "request.handed-over")) call.requests.add(safe.request);
      if (safe.call === call.call && endsCall(safe)) call.ended = true;
      if (!call.ended) continue;
      const summary = summarizeCall(call.events, call.run, call.call);
      this.#write(summary);
      if (summary.requests.open === 0 && summary.requests.handoverPending === 0) this.#calls.delete(`${call.run}\0${call.call}`);
    }
  }
  /** Waits for writes already scheduled. */
  async flush(): Promise<void> { await this.#pending; }

  /** Queues an atomic private write using an exclusively created, no-follow temporary file. */
  #write(summary: ReturnType<typeof summarizeCall>): void {
    const name = createHash("sha256").update(`${summary.run}\0${summary.call}`).digest("hex");
    const path = join(this.#dir, `${name}.json`);
    this.#pending = this.#pending.then(async () => {
      ensurePrivateDir(this.#dir, { narrowExisting: true });
      const suffix = this.#temporarySuffix();
      if (!/^[0-9a-f]{16}$/.test(suffix)) throw new Error("Invalid summary temporary suffix");
      const temporary = `${path}.${suffix}.tmp`;
      const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, PRIVATE_FILE_MODE);
      try {
        try {
          await file.writeFile(`${JSON.stringify(summary)}\n`, "utf8");
        } finally {
          await file.close();
        }
        await rename(temporary, path);
      } catch (error) {
        await unlink(temporary).catch(() => {
          // Retention prunes a temporary file that cannot be removed here.
        });
        throw error;
      }
    }).catch(() => { this.#writeErrors += 1; });
  }
}
