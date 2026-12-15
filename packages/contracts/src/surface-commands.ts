/**
 * The commands a surface may send the bridge: their names, the arguments each takes and the
 * result its ack carries, and the reasons the bridge gives when it does not apply one.
 *
 * A command is an intent; its effect shows up in the next bridge state. The result carries only
 * what state cannot: an SDP answer, a minted link (whose fragment is its key), whether a page took
 * focus, how a `call.place` was decided. `session.bind` and `call.place` name the agent session by
 * its id alone: the inbox socket and messaging token that reaching a session takes are resolved
 * on the bridge and never travel in a command, an ack or an event. New controls become new
 * commands here, never new routes. Which surface role may send which command is the bridge's
 * allow list, not part of this contract.
 *
 * `call.place` carries a direct Call action on the terminal socket. The bridge
 * decides it atomically, and its ack's `result` says what it decided, the state changing only for
 * `placing`:
 *  - `placing`: no call was up or being placed; the bridge is bound to that session now and waits
 *    for the page to start it (`call.placement` in state, `waiting`, under the answer's `call`);
 *  - `here`: a call is already up, or being placed, on that session; nothing changed;
 *  - `busy`: a call is up (`starting` false) or being placed (`starting` true) on another session,
 *    named by its label, on the laptop or the phone (`media`); nothing changed. Sending
 *    `call.place` again with `replacing` set to the answer's `call` hangs that call up and places
 *    this one, but only while that same call is the one up: if a different call is up meanwhile,
 *    the answer is `busy` again, for that call; if no call is up any more, the call is placed.
 *
 * `remoteLink.mintForSession` is a direct user command in the named session asking for its
 * phone invitation. It binds an idle bridge there through the same session-choice path as Call;
 * another session's live or starting call is refused, never moved. Its link is a secret result, answered on the requesting connection. The sending plugin owns
 * the user-origin check; another local process can claim that surface's role and session id.
 *
 * `call.reportMicrophone` is the device holding the call's microphone stating a fact about it:
 * `lost` once the microphone in use went away and no other could be opened, so the user can no
 * longer be heard, and not `lost` once a microphone is back. Only the call's own microphone holder
 * may report it; the bridge tells the voice model once per loss, so the user hears it without a
 * screen. It never carries what the user said, and nothing about it can answer a permission, stop
 * Claude or hang up.
 *
 * `call.reportPeer` is the laptop page telling the bridge how its WebRTC connection to GPT-Live
 * stands when that changes. It is a report, not an intent: it changes no state and exists so the
 * bridge's event log can show the page's side of a call that dropped. The bridge bounds what it
 * logs, and its answer says what became of the report: `logged`, `repeat` (the same states as the
 * surface's last report, not logged) or `limit` (this call's cap on logged reports is spent).
 *
 * `replacing` is a person's yes, pressed on the band. Only the `control` role may send `call.place`
 * (the bridge's allow list), so nothing on the voice side (the voice model's tools and trigger
 * phrases, the page, the phone, a spoken request) can answer that question.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Commands")
 */
import { z } from "zod";
import { userNameSchema } from "./call.js";

/**
 * A WebRTC SDP offer: non-blank, and never trimmed, since SDP lines end in CRLF and the final
 * line's CRLF is significant to OpenAI's parser.
 *
 * @see https://www.rfc-editor.org/rfc/rfc8866#section-5
 */
const sdpOfferSchema = z.string().refine((value) => value.trim().length > 0, "sdpOffer must not be blank");

/** An agent session's id as a surface names it in `session.bind`: trimmed, 1 to 128 characters. */
const sessionIdSchema = z.string().trim().min(1).max(128);

/**
 * The id the bridge gives a call (or a call being placed) when it answers `call.place` with
 * `busy`; sending it back as `replacing` is the person's yes to hanging that call up.
 */
const callIdSchema = z.string().min(1).max(128);

/**
 * The states of a page's `RTCPeerConnection`, and of its ICE transport, as the browser names them.
 *
 * @see https://www.w3.org/TR/webrtc/#rtcpeerconnectionstate-enum
 * @see https://www.w3.org/TR/webrtc/#rtciceconnectionstate-enum
 * @public
 */
export const PEER_CONNECTION_STATES = ["new", "connecting", "connected", "disconnected", "failed", "closed"] as const;
/**
 * The states of a page's ICE transport, as the browser names them.
 *
 * @see https://www.w3.org/TR/webrtc/#rtciceconnectionstate-enum
 * @public
 */
export const ICE_CONNECTION_STATES = [
  "new",
  "checking",
  "connected",
  "completed",
  "failed",
  "disconnected",
  "closed",
] as const;

/** One of {@link PEER_CONNECTION_STATES}: a state of a page's `RTCPeerConnection`. @public */
export type PeerConnectionState = (typeof PEER_CONNECTION_STATES)[number];
/** One of {@link ICE_CONNECTION_STATES}: a state of a page's ICE transport. @public */
export type IceConnectionState = (typeof ICE_CONNECTION_STATES)[number];

/** Each command's argument schema, by name. Strict, so a command cannot carry unknown fields. @public */
export const commandArgsSchemas = {
  "call.start": z.strictObject({
    sdpOffer: sdpOfferSchema,
    user: userNameSchema.exactOptional(),
    /** The ring shown when the person pressed Call. An old press cannot answer a newer ring. */
    ring: callIdSchema.exactOptional(),
    /** The binding shown when Call was pressed or accepted. Null means the page was unbound. */
    bindingGeneration: z.number().int().min(0).nullable(),
  }),
  "call.setMuted": z.strictObject({ muted: z.boolean() }),
  "call.reportMicrophone": z.strictObject({ lost: z.boolean() }),
  "call.hangUp": z.strictObject({}),
  "conversation.end": z.strictObject({}),
  /** Retires only the displayed pending mailbox; no link secret is accepted. */
  "remoteLink.cancel": z.strictObject({ id: z.string().min(1).max(128) }),
  "remoteLink.mint": z.strictObject({ user: userNameSchema.exactOptional() }),
  "remoteLink.mintForSession": z.strictObject({ sessionId: sessionIdSchema }),
  "page.focus": z.strictObject({}),
  "call.reportPeer": z.strictObject({
    connection: z.enum(PEER_CONNECTION_STATES),
    ice: z.enum(ICE_CONNECTION_STATES),
  }),
  "session.bind": z.strictObject({ sessionId: sessionIdSchema }),
  "call.place": z.strictObject({ sessionId: sessionIdSchema, replacing: callIdSchema.exactOptional() }),
} as const;

/** Each command's result schema, by name; `undefined` for a command whose ack carries no result. @public */
export const commandResultSchemas = {
  "call.start": z.strictObject({ sdpAnswer: z.string() }),
  "call.setMuted": z.undefined(),
  "call.reportMicrophone": z.undefined(),
  "call.hangUp": z.undefined(),
  "conversation.end": z.undefined(),
  "remoteLink.cancel": z.undefined(),
  "remoteLink.mint": z.strictObject({ id: z.string(), link: z.string(), expiresAt: z.string() }),
  "remoteLink.mintForSession": z.strictObject({ id: z.string(), link: z.string(), expiresAt: z.string() }),
  "page.focus": z.strictObject({ focused: z.boolean() }),
  "call.reportPeer": z.strictObject({ outcome: z.enum(["logged", "repeat", "limit"]) }),
  "session.bind": z.undefined(),
  "call.place": z.discriminatedUnion("outcome", [
    z.strictObject({ outcome: z.literal("placing"), call: callIdSchema }),
    z.strictObject({ outcome: z.literal("here") }),
    z.strictObject({
      outcome: z.literal("busy"),
      call: callIdSchema,
      starting: z.boolean(),
      /**
       * Which device holds that call's microphone, so the question can say it is a phone call;
       * null while it is still placed and waiting for a page, before any device holds it.
       */
      media: z.enum(["laptop", "phone"]).nullable(),
      session: z.strictObject({ label: z.string() }),
    }),
  ]),
} as const;

/** The name of a command the bridge knows. @public */
export type CommandName = keyof typeof commandArgsSchemas;

/** Every command name, in the order the design lists them. @public */
export const COMMAND_NAMES = Object.keys(commandArgsSchemas) as readonly CommandName[];

/** The validated arguments of command `N` (a user name is trimmed). @public */
export type CommandArgs<N extends CommandName> = z.output<(typeof commandArgsSchemas)[N]>;

/** What command `N`'s ack carries as `result`; `undefined` when it carries none. @public */
export type CommandResult<N extends CommandName> = z.output<(typeof commandResultSchemas)[N]>;

/** Whether `name` is a command the bridge knows. @public */
export function isCommandName(name: string): name is CommandName {
  return Object.hasOwn(commandArgsSchemas, name);
}

/**
 * Why a command did not receive an acknowledgement:
 * - `unknown-command`: no command has that name;
 * - `invalid-args`: the arguments do not fit the command's schema;
 * - `not-allowed`: this surface's role may never send it (or not over this transport);
 * - `not-allowed-now`: allowed, but not in the bridge's current state;
 * - `superseded`: another connection took over this command's result;
 * - `unavailable`: the feature it needs is not configured (voice, remote links);
 * - `failed`: the bridge tried and an upstream failed.
 *
 * @public
 */
export const REJECT_REASONS = [
  "unknown-command",
  "invalid-args",
  "not-allowed",
  "not-allowed-now",
  "unavailable",
  "superseded",
  "failed",
] as const;
/** One of {@link REJECT_REASONS}: why the bridge rejected a surface's command. @public */
export type RejectReason = (typeof REJECT_REASONS)[number];

/** Runtime schema of a {@link RejectReason}. @public */
export const rejectReasonSchema = z.enum(REJECT_REASONS);
