/**
 * The bridge's structured event log: an append-only JSONL file per UTC day,
 * `bridge-YYYY-MM-DD.jsonl` in the events directory (`~/.agentvox/events` unless
 * `VOX_EVENTS_DIR` says otherwise), one event per line, so that what happened to a spoken request
 * can be reconstructed after the fact by matching correlation ids.
 *
 * Responsibilities: stamping each event (format version, ISO instant, sequence number, run id);
 * redacting it once, before any sink sees it; handing it to the in-process sinks (the terminal's
 * human line); and appending it to the day's file, rotating to `bridge-YYYY-MM-DD-N.jsonl` once a
 * file reaches its size cap and pruning event and summary files older than the retention window at start-up.
 *
 * The directory and its files are owner-only (`0700` / `0600`): the log holds spoken text and
 * working directories. Real directories and files left by an earlier run are narrowed at start-up;
 * each append rejects a final symlink, a non-regular file, a file owned by another account when
 * ownership is available, or a file granting group or other access.
 *
 * Invariant: the log never blocks or breaks its callers. `emit` is synchronous and never throws;
 * file writes are queued in memory and drained in the background; a write that fails is counted
 * in `writeErrors`, never thrown; a sink that throws is skipped. The bridge must keep serving a
 * call even when the log cannot be written.
 *
 * What events exist, and what each carries, is `events.ts`'s concern; what counts as a secret is
 * `redact.ts`'s.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.2, the event log)
 * @see https://jsonlines.org/
 */
import { randomBytes } from "node:crypto";
import { constants, lstatSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { CorrelationIds } from "@agtvox/contracts";
import type { EmitInput, EventKind, EventLevel, EventSink, LoggedEvent } from "./events.js";
import {
  AGENTVOX_HOME,
  PRIVATE_FILE_MODE,
  ensurePrivateDir,
  makePrivate,
} from "../private-files.js";
import { redact } from "./redact.js";

/** Where the event files live unless `VOX_EVENTS_DIR` names another directory. */
export const DEFAULT_EVENTS_DIR = join(AGENTVOX_HOME, "events");

/** A file is rotated once it reaches this size; a line is never split across files. */
export const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;

/** Files dated more than this many days before start-up are deleted. */
export const DEFAULT_KEEP_DAYS = 14;

/** `bridge-<UTC date>.jsonl`, or `bridge-<UTC date>-<N>.jsonl` for the Nth rotation that day. */
const EVENT_FILE = /^bridge-(\d{4}-\d{2}-\d{2})(?:-(\d+))?\.jsonl$/;

/** Derived call summaries use a digest filename and share the event log's retention window. */
const SUMMARY_FILE = /^[0-9a-f]{64}\.json(?:\.(?:[0-9a-f]{16}\.)?tmp)?$/;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Permission bits that allow any access by the file's group or other accounts. */
const GROUP_AND_OTHER = 0o077;

/**
 * Opens a destination for validation without following a final symlink or waiting on a FIFO.
 * Non-regular files are rejected before anything is written.
 */
const PRIVATE_APPEND_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * The order the human line names ids in: the narrowest first (the request or permission a line is
 * about), the widest (the bound session) last. `run` is left out, since one terminal shows one run.
 */
const HUMAN_ID_ORDER = ["request", "permission", "command", "call", "surface", "mailbox", "session"] as const;

/** The ids a logged line carries as top-level keys, in the order they are written. */
const LOGGED_ID_NAMES = ["session", "call", "surface", "request", "permission", "mailbox", "command"] as const;

/** A fresh id for one bridge process: `r_` and 6 hex characters. */
export function newRunId(): string {
  return `r_${randomBytes(3).toString("hex")}`;
}

/** The events directory for an environment: `VOX_EVENTS_DIR` when set and non-empty. */
export function eventsDirFromEnv(env: Readonly<Record<string, string | undefined>>): string {
  const dir = env["VOX_EVENTS_DIR"];
  return dir === undefined || dir === "" ? DEFAULT_EVENTS_DIR : dir;
}

/**
 * Whether the log may hold spoken text in full (true, the default) or only its length (false,
 * when `VOX_LOG_TRANSCRIPT` is `off`). The log stays on the user's laptop, so the words are kept
 * unless they ask otherwise.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.2, "Transcripts")
 */
export function transcriptLoggingFromEnv(env: NodeJS.ProcessEnv): boolean {
  return env["VOX_LOG_TRANSCRIPT"]?.trim().toLowerCase() !== "off";
}

/**
 * Where the terminal shows an event: errors on stderr, warnings and information on stdout, and
 * `debug` events nowhere (they are in the file).
 */
export function terminalStream(level: EventLevel): "stdout" | "stderr" | null {
  if (level === "debug") return null;
  return level === "error" ? "stderr" : "stdout";
}

/**
 * The terminal's rendering of an event: the instant, the level padded to five, the source, the
 * kind, the ids in scope as `name=value`, then the message.
 */
export function humanLine(e: LoggedEvent): string {
  const ids = HUMAN_ID_ORDER.flatMap((name) => {
    const value = e[name];
    return value === undefined ? [] : [`${name}=${value}`];
  });
  const parts = [e.ts, e.level.padEnd(5), e.src, e.kind, ...ids];
  if (e.msg !== "") parts.push(e.msg);
  if (e.kind === "voice.start-failed" && typeof e.data === "object" && e.data !== null && "detail" in e.data) {
    parts.push(JSON.stringify(e.data.detail));
  }
  return parts.join(" ");
}

/** Options for {@link EventLog}. */
export interface EventLogOptions {
  /** The events directory; created on the first write if missing. */
  readonly dir: string;
  /** This bridge process's run id ({@link newRunId}). */
  readonly run: string;
  /** The clock; its UTC date picks the file. */
  readonly now?: () => Date;
  readonly maxFileBytes?: number;
  readonly keepDays?: number;
  /**
   * Whether `dir` is the bridge's own, to be narrowed to the owner if it already exists with wider
   * permissions. True by default only for {@link DEFAULT_EVENTS_DIR}: a directory named through
   * `VOX_EVENTS_DIR` may be a home or a shared folder, so an existing one is left as it is (a new
   * one is still created owner-only, and the event files in either are owner-only).
   */
  readonly narrowDir?: boolean;
  /** In-process consumers (the terminal), handed each event after redaction, in emit order. */
  readonly sinks?: readonly ((e: LoggedEvent) => void)[];
}

/** The file the next line goes to, and how many bytes it holds so far. */
interface CurrentFile {
  readonly date: string;
  readonly index: number;
  bytes: number;
}

/** Lines waiting to be appended to one file. */
interface PendingWrite {
  readonly path: string;
  text: string;
  count: number;
}

/**
 * Appends through a descriptor only after it proves the destination is a private regular file.
 * Descriptor validation keeps a path replacement from redirecting transcripts between the open
 * and the write.
 */
async function appendPrivateFile(path: string, text: string): Promise<void> {
  const file = await open(path, PRIVATE_APPEND_FLAGS, PRIVATE_FILE_MODE);
  try {
    const info = await file.stat();
    const uid = process.getuid?.();
    if (!info.isFile() || (uid !== undefined && info.uid !== uid) || (info.mode & GROUP_AND_OTHER) !== 0) {
      throw new Error("Event log destination is not a private file");
    }
    await file.writeFile(text, "utf8");
  } finally {
    await file.close();
  }
}

/** The bridge's event log. See the module comment for its contract. */
export class EventLog {
  readonly #dir: string;
  readonly #run: string;
  readonly #now: () => Date;
  readonly #maxFileBytes: number;
  readonly #narrowDir: boolean;
  readonly #sinks: readonly ((e: LoggedEvent) => void)[];
  #seq = 0;
  #writeErrors = 0;
  #closed = false;
  #current: CurrentFile | null = null;
  #dirReady = false;
  readonly #queue: PendingWrite[] = [];
  #draining = false;
  #drained: Promise<void> = Promise.resolve();

  constructor(opts: EventLogOptions) {
    this.#dir = opts.dir;
    this.#run = opts.run;
    this.#now = opts.now ?? (() => new Date());
    this.#maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.#narrowDir = opts.narrowDir ?? opts.dir === DEFAULT_EVENTS_DIR;
    this.#sinks = opts.sinks ?? [];
    this.#narrowExisting();
    this.#prune(opts.keepDays ?? DEFAULT_KEEP_DAYS);
  }

  /** How many events failed to reach the file (they still reached the sinks). */
  get writeErrors(): number {
    return this.#writeErrors;
  }

  /**
   * Records one event: stamps and redacts it, hands it to every sink, and queues it for the file.
   * Synchronous, never throws; after {@link close} it does nothing.
   */
  readonly emit: EventSink = <K extends EventKind>(input: EmitInput<K>): void => {
    if (this.#closed) return;
    this.#seq += 1;
    const event = redact(this.#stamp(input)) as LoggedEvent;
    for (const sink of this.#sinks) {
      try {
        sink(event);
      } catch {
        // A broken sink must not stop the others, the file or the caller.
      }
    }
    let line: string;
    try {
      line = `${JSON.stringify(event)}\n`;
    } catch {
      this.#writeErrors += 1;
      return;
    }
    this.#enqueue(this.#pathFor(event.ts.slice(0, 10), Buffer.byteLength(line, "utf8")), line);
  };

  /** Resolves once every event emitted so far has been written or counted as lost. */
  async flush(): Promise<void> {
    while (this.#draining) await this.#drained;
  }

  /** Stops accepting events and waits for the queued ones to be written. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.flush();
  }

  #stamp<K extends EventKind>(input: EmitInput<K>): Record<string, unknown> {
    const out: Record<string, unknown> = {
      v: 1,
      ts: this.#now().toISOString(),
      seq: this.#seq,
      run: this.#run,
      level: input.level,
      src: input.src,
      kind: input.kind,
      msg: input.msg,
    };
    const ids: CorrelationIds = input.ids ?? {};
    for (const name of LOGGED_ID_NAMES) {
      const value = ids[name];
      if (value !== undefined) out[name] = value;
    }
    out["data"] = input.data;
    if (input.durMs !== undefined) out["durMs"] = input.durMs;
    return out;
  }

  /** Picks the file for a line of `bytes` bytes on UTC `date`, rotating a full file. */
  #pathFor(date: string, bytes: number): string {
    let current = this.#current;
    if (current?.date !== date) current = this.#newestFileOf(date);
    if (current.bytes >= this.#maxFileBytes) current = { date, index: current.index + 1, bytes: 0 };
    current.bytes += bytes;
    this.#current = current;
    return join(this.#dir, fileName(current.date, current.index));
  }

  /** The newest existing file for `date` and its size, so a restarted bridge appends to it. */
  #newestFileOf(date: string): CurrentFile {
    let index = 0;
    try {
      for (const name of readdirSync(this.#dir)) {
        const match = EVENT_FILE.exec(name);
        if (match?.[1] !== date) continue;
        index = Math.max(index, Number(match[2] ?? "0"));
      }
    } catch {
      return { date, index: 0, bytes: 0 };
    }
    let bytes = 0;
    try {
      bytes = statSync(join(this.#dir, fileName(date, index))).size;
    } catch {
      // No file for this date yet.
    }
    return { date, index, bytes };
  }

  /** Narrows an events directory and event files left by an earlier run to the owner. */
  #narrowExisting(): void {
    let names: string[];
    try {
      // A symlinked events directory is usable, but does not authorize chmod on its target or contents.
      if (!lstatSync(this.#dir).isDirectory()) return;
      names = readdirSync(this.#dir);
    } catch {
      return;
    }
    if (this.#narrowDir) makePrivate(this.#dir);
    for (const name of names) {
      if (EVENT_FILE.test(name)) makePrivate(join(this.#dir, name));
    }
  }

  /** Deletes event files dated more than `keepDays` before the clock's UTC date. */
  #prune(keepDays: number): void {
    const now = this.#now();
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    let names: string[];
    try {
      names = readdirSync(this.#dir);
    } catch {
      return;
    }
    for (const name of names) {
      const date = EVENT_FILE.exec(name)?.[1];
      if (date === undefined) continue;
      const day = Date.parse(`${date}T00:00:00.000Z`);
      if (Number.isNaN(day) || (today - day) / DAY_MS <= keepDays) continue;
      try {
        unlinkSync(join(this.#dir, name));
      } catch {
        // A file that cannot be deleted is left for the next start-up.
      }
    }
    // Summary files have digest names, so their modification day supplies their retention date.
    const summaries = join(this.#dir, "summaries");
    let summaryNames: string[];
    try {
      // A symlink may be used for writing, but does not authorize pruning its target's files.
      if (!lstatSync(this.#dir).isDirectory() || !lstatSync(summaries).isDirectory()) return;
      summaryNames = readdirSync(summaries);
    } catch { return; }
    for (const name of summaryNames) {
      if (!SUMMARY_FILE.test(name)) continue;
      const path = join(summaries, name);
      try {
        const modified = statSync(path).mtime;
        const day = Date.UTC(modified.getUTCFullYear(), modified.getUTCMonth(), modified.getUTCDate());
        if ((today - day) / DAY_MS > keepDays) unlinkSync(path);
      } catch {
        // A file that cannot be inspected or deleted is left for the next start-up.
      }
    }
  }

  #enqueue(path: string, line: string): void {
    const last = this.#queue.at(-1);
    if (last?.path === path) {
      last.text += line;
      last.count += 1;
    } else {
      this.#queue.push({ path, text: line, count: 1 });
    }
    if (this.#draining) return;
    this.#draining = true;
    this.#drained = this.#drain();
  }

  async #drain(): Promise<void> {
    try {
      for (let batch = this.#queue.shift(); batch !== undefined; batch = this.#queue.shift()) {
        try {
          if (!this.#dirReady) {
            ensurePrivateDir(this.#dir, { narrowExisting: this.#narrowDir });
            this.#dirReady = true;
          }
          await appendPrivateFile(batch.path, batch.text);
        } catch {
          this.#writeErrors += batch.count;
        }
      }
    } finally {
      this.#draining = false;
    }
  }
}

function fileName(date: string, index: number): string {
  return index === 0 ? `bridge-${date}.jsonl` : `bridge-${date}-${String(index)}.jsonl`;
}
