/**
 * The envelopes a surface and the bridge exchange, the same on every transport (WebSocket,
 * polling, the phone's mailbox): a surface says `hello` and sends `command`s; the bridge answers
 * with the full `state` (after `hello` and after every change), an `ack` or `rejected` for each
 * command, and `event`s that enrich state but are never needed to render it. Command names are
 * length-bounded because transports may retain command outcomes for idempotency and polling.
 *
 * A surface is identified by `{ host, role, id }`. The role says what it is and is what the allow
 * list and field visibility key on; the host only names where it runs, so a new host needs no
 * change here. The user's name rides on the commands that start a call, never on `hello`.
 *
 * `run` names the bridge process run and `rev` counts state changes within it. A surface resyncs
 * only on reconnect and when it sees a new `run`; a gap in `rev` needs nothing, since every
 * `state` is complete. Transport framing (heartbeats, close codes) is not an envelope.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Envelopes")
 */
import { z } from "zod";
import { rejectReasonSchema, type RejectReason } from "./surface-commands.js";
import { bridgeStateSchema, type BridgeState } from "./surface-state.js";

/** The surface protocol version a `hello` must name. @public */
export const SURFACE_PROTOCOL = 1;

/**
 * What a surface is: `media` holds the mic on this machine (the laptop page); `control` shows
 * state and sends controls without a mic (the band); `remote-media` holds the mic through the
 * mailbox (the phone); `launcher` is a one-shot command-line caller (the start script, `vox link`).
 *
 * @public
 */
export const SURFACE_ROLES = ["media", "control", "remote-media", "launcher"] as const;
/** One of {@link SURFACE_ROLES}: what kind of surface a connection is. @public */
export type SurfaceRole = (typeof SURFACE_ROLES)[number];

/** Who is talking to the bridge: where it runs, what it is, and its own id. @public */
export interface SurfaceIdentity {
  /** Where the surface runs (`page`, `claude-code`, `phone`, `cli`, …); 1 to 64 characters. */
  readonly host: string;
  readonly role: SurfaceRole;
  /** The surface's own id, made by the surface; 1 to 128 characters. */
  readonly id: string;
}

/** Runtime schema of a {@link SurfaceIdentity}. @public */
export const surfaceIdentitySchema = z.strictObject({
  host: z.string().min(1).max(64),
  role: z.enum(SURFACE_ROLES),
  id: z.string().min(1).max(128),
});

/** The first envelope on a connection. @public */
export interface HelloEnvelope {
  readonly type: "hello";
  readonly protocol: typeof SURFACE_PROTOCOL;
  readonly surface: SurfaceIdentity;
}

/**
 * An intent from a surface. `name` is any string up to 128 characters, so an ordinary unknown
 * command still parses and can be rejected by its `id`; `id` is unique per surface, and a repeated
 * id is the same command.
 *
 * @public
 */
export interface CommandEnvelope {
  readonly type: "command";
  readonly id: string;
  readonly name: string;
  readonly args: unknown;
  /** Requests the outcome of an earlier call start or takes over its pending answer. */
  readonly resume?: true;
}

/** Runtime schema of a {@link CommandEnvelope}. @public */
export const commandEnvelopeSchema = z.strictObject({
  type: z.literal("command"),
  id: z.string().min(1).max(128),
  name: z.string().max(128),
  args: z.unknown(),
  resume: z.literal(true).exactOptional(),
});

/** Anything a surface sends the bridge. @public */
export type SurfaceEnvelope = HelloEnvelope | CommandEnvelope;

/** Runtime schema of a {@link SurfaceEnvelope}. @public */
export const surfaceEnvelopeSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("hello"), protocol: z.literal(SURFACE_PROTOCOL), surface: surfaceIdentitySchema }),
  commandEnvelopeSchema,
]);

/** The bridge's full state at revision `rev` of run `run`; one shape for a snapshot and a change. @public */
export interface StateEnvelope {
  readonly type: "state";
  readonly run: string;
  readonly rev: number;
  readonly state: BridgeState;
}

/**
 * A command was applied, and the state at `rev` reflects it. `result` is what the command returns
 * that state cannot, and goes only to the surface that sent the command.
 *
 * @public
 */
export interface AckEnvelope {
  readonly type: "ack";
  readonly commandId: string;
  readonly rev: number;
  readonly result?: unknown;
}

/** A command was not applied: a machine reason and a message a person can read. @public */
export interface RejectedEnvelope {
  readonly type: "rejected";
  readonly commandId: string;
  readonly reason: RejectReason;
  readonly message: string;
}

/**
 * Who or what ended a call, as a page is told. `terminal`, `page` and `phone` are the surfaces a
 * person pressed Hang up on; `agent` is the voice agent hanging up at the user's request;
 * `moved-to-phone` is a phone taking the call over. `page-lost` (the page holding the call
 * vanished past the grace period) and `phone-link-failed` (the bridge ended a phone call whose
 * answer never reached the phone) are the bridge acting alone: no person asked, so a page names
 * no one. The bridge ends a call `phone-link-failed` only when that call's answer could not be
 * written to the mailbox, and it does not broadcast the end of a call whose answer is unwritten,
 * so pages are not told this value for that call; it is recorded in the event log and the call
 * summary. This is what the bridge emits and is closed, so it cannot send a value outside it; a
 * surface that receives frames reads it through {@link receivedBridgeEnvelopeSchema}, which
 * tolerates a value it does not know.
 *
 * @public
 */
export const callEndedBySchema = z.enum([
  "terminal",
  "page",
  "phone",
  "agent",
  "moved-to-phone",
  "page-lost",
  "phone-link-failed",
  "phone-rejoin-expired",
  "ended-from-laptop",
]);

/** Who or what ended a call; see {@link callEndedBySchema}. @public */
export type CallEndedBy = z.infer<typeof callEndedBySchema>;

/** Something that happened and is not state: a caption, how a call ended, a log line for a toast. @public */
export type SurfaceEventBody =
  | { readonly kind: "caption"; readonly role: "user" | "assistant"; readonly text: string; readonly final: boolean }
  | { readonly kind: "call.ended"; readonly by: CallEndedBy }
  | { readonly kind: "log"; readonly level: "info" | "warn" | "error"; readonly message: string };

/** Event members that do not depend on how a call's ending is read. */
const captionEventSchema = z.strictObject({
  kind: z.literal("caption"),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  final: z.boolean(),
});
const logEventSchema = z.strictObject({
  kind: z.literal("log"),
  level: z.enum(["info", "warn", "error"]),
  message: z.string(),
});

/** Runtime schema of a {@link SurfaceEventBody}: what the bridge may emit, with a closed `by`. @public */
export const surfaceEventBodySchema = z.discriminatedUnion("kind", [
  captionEventSchema,
  z.strictObject({ kind: z.literal("call.ended"), by: callEndedBySchema }),
  logEventSchema,
]);

/**
 * What a surface reads for a call's ending: a {@link CallEndedBy}, or `unrecognised` when the
 * sender named an origin this surface's contract does not know (a newer bridge). The surface
 * shows an ending with no origin it can name, rather than dropping the frame and showing nothing.
 *
 * @public
 */
export type ReceivedCallEndedBy = CallEndedBy | "unrecognised";

/** A known origin as is, any other string as `unrecognised`; a missing or non-string `by` still fails. */
const receivedCallEndedBySchema = callEndedBySchema.or(z.string().transform((): "unrecognised" => "unrecognised"));

/** An event as a surface receives it; see {@link ReceivedCallEndedBy}. @public */
export type ReceivedSurfaceEventBody =
  | Exclude<SurfaceEventBody, { readonly kind: "call.ended" }>
  | { readonly kind: "call.ended"; readonly by: ReceivedCallEndedBy };

/** Runtime schema of a {@link ReceivedSurfaceEventBody}. @public */
export const receivedSurfaceEventBodySchema = z.discriminatedUnion("kind", [
  captionEventSchema,
  z.strictObject({ kind: z.literal("call.ended"), by: receivedCallEndedBySchema }),
  logEventSchema,
]);

/** An event, as an envelope. @public */
export interface EventEnvelope {
  readonly type: "event";
  readonly event: SurfaceEventBody;
}

/** Anything the bridge sends a surface. @public */
export type BridgeEnvelope = StateEnvelope | AckEnvelope | RejectedEnvelope | EventEnvelope;

/** A state revision: a non-negative integer. */
const revSchema = z.number().int().nonnegative();

/**
 * Runtime schema of an {@link AckEnvelope}. Exported on its own for transports that carry a
 * command's answer inside their own framing (polling answers, the phone's mailbox object).
 *
 * @public
 */
export const ackEnvelopeSchema = z.strictObject({
  type: z.literal("ack"),
  commandId: z.string(),
  rev: revSchema,
  result: z.unknown().optional(),
});

/** Runtime schema of a {@link RejectedEnvelope}; exported for the same reason as {@link ackEnvelopeSchema}. @public */
export const rejectedEnvelopeSchema = z.strictObject({
  type: z.literal("rejected"),
  commandId: z.string(),
  reason: rejectReasonSchema,
  message: z.string(),
});

const stateEnvelopeSchema = z.strictObject({ type: z.literal("state"), run: z.string(), rev: revSchema, state: bridgeStateSchema });

/** Runtime schema of a {@link BridgeEnvelope}. @public */
export const bridgeEnvelopeSchema = z.discriminatedUnion("type", [
  stateEnvelopeSchema,
  ackEnvelopeSchema,
  rejectedEnvelopeSchema,
  z.strictObject({ type: z.literal("event"), event: surfaceEventBodySchema }),
]);

/**
 * Runtime schema of a {@link BridgeEnvelope} as a surface reads it: the same, except a
 * `call.ended` naming an origin the surface does not know parses as `unrecognised` instead of
 * failing the frame. Every other frame that does not parse is still refused.
 *
 * @public
 */
export const receivedBridgeEnvelopeSchema = z.discriminatedUnion("type", [
  stateEnvelopeSchema,
  ackEnvelopeSchema,
  rejectedEnvelopeSchema,
  z.strictObject({ type: z.literal("event"), event: receivedSurfaceEventBodySchema }),
]);
