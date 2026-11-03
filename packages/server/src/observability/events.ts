/**
 * The bridge's event catalogue: every kind of event the bridge records, each with the type of its
 * `data`, and the shapes an event takes on its way in (`EmitInput`) and once logged
 * (`LoggedEvent`).
 *
 * The catalogue is a TypeScript type so that a misspelled kind, or `data` of the wrong shape, does
 * not compile. A kind is `<noun>.<verb>`, named after the fact it records; once written to a log
 * its meaning never changes, since log readers and reports match on it. `data` holds the facts a
 * reader filters or aggregates on; `msg` is the human sentence the terminal shows.
 *
 * This module holds types only. Writing events is `event-log.ts`'s job; stripping secrets is
 * `redact.ts`'s.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.2, the event log)
 */
import type { CorrelationIds, RejectReason, SurfaceRole } from "@agtvox/contracts";

/**
 * Which part of the bridge recorded an event: the observability design's sources, with its `ui`
 * spelled `surface` (the architecture's name for anything that shows the call). `page`, for
 * events shipped from the browser, arrives with that feature.
 */
export type EventSource = "bridge" | "router" | "inbox" | "hooks" | "voice" | "tool" | "surface" | "mailbox" | "cli";

/** How much an event matters to someone reading the log. */
export type EventLevel = "info" | "warn" | "error";

/** Every event kind the bridge records, mapped to the type of its `data`. */
export interface EventCatalogue {
  /** The bridge process is serving: its package version, HTTP port and process id. */
  "bridge.started": { readonly version: string; readonly port: number; readonly pid: number };
  /** The bridge process is shutting down. */
  "bridge.stopped": Record<string, never>;
  /**
   * A surface sent a command the dispatcher had not seen (ids: `surface`, `command`). `name` is
   * as sent, so an unknown command shows up too. Its arguments are never recorded: `call.start`
   * carries an SDP offer.
   */
  "surface.command": { readonly name: string };
  /** A command was applied and the state at `rev` reflects it. Its result is never recorded. */
  "surface.ack": { readonly name: string; readonly rev: number };
  /** A command was not applied, and why. */
  "surface.rejected": { readonly name: string; readonly reason: RejectReason };
  /** A surface said `hello` on the WebSocket (ids: `surface`). */
  "surface.connected": { readonly host: string; readonly role: SurfaceRole };
  /** A greeted surface's WebSocket closed, with its close code (ids: `surface`). */
  "surface.closed": { readonly code: number };
}

/** The name of an event kind. */
export type EventKind = keyof EventCatalogue;

/** One event as a call site emits it. */
export interface EmitInput<K extends EventKind> {
  readonly level: EventLevel;
  readonly src: EventSource;
  readonly kind: K;
  /** The human sentence for the terminal; the facts a reader filters on belong in `data`. */
  readonly msg: string;
  /** Every correlation id in scope where the event was made. */
  readonly ids?: CorrelationIds;
  readonly data: EventCatalogue[K];
  /** On an event that closes a span (a post, a create, a hold): how long the span took. */
  readonly durMs?: number;
}

/** Where call sites send events. It never throws and never waits on a write. */
export type EventSink = <K extends EventKind>(event: EmitInput<K>) => void;

/** The correlation ids an event carries as top-level keys; `run` is the log's own. */
type FlattenedIds = Omit<CorrelationIds, "run">;

/**
 * One event as the log records it: one JSON line (observability §3.2). The ids are flattened to
 * top-level keys; `data` is whatever the redaction pass left of the emitted data.
 */
export interface LoggedEvent extends FlattenedIds {
  /** The line format's version. */
  readonly v: 1;
  /** When the event was emitted, as an ISO 8601 UTC instant. */
  readonly ts: string;
  /** Position in this run's sequence, from 1, so a reader can spot lost or reordered lines. */
  readonly seq: number;
  /** The bridge process that recorded it. */
  readonly run: string;
  readonly level: EventLevel;
  readonly src: EventSource;
  readonly kind: EventKind;
  readonly msg: string;
  readonly data: unknown;
  readonly durMs?: number;
}
