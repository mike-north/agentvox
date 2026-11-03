/**
 * The commands a surface may send the bridge: their names, the arguments each takes and the
 * result its ack carries, and the reasons the bridge gives when it does not apply one.
 *
 * A command is an intent; its effect shows up in the next bridge state. The result carries only
 * what state cannot: an SDP answer, a minted link (whose fragment is its key), whether a page took
 * focus. `session.bind` names the agent session to bind to by its id alone: the inbox socket and
 * messaging token that reaching a session takes are resolved on the bridge and never travel in a
 * command, an ack or an event. New controls become new commands here, never new routes. Which surface role may send
 * which command is the bridge's allow list, not part of this contract.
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

/** Each command's argument schema, by name. Strict, so a command cannot carry unknown fields. */
export const commandArgsSchemas = {
  "call.start": z.strictObject({ sdpOffer: sdpOfferSchema, user: userNameSchema.exactOptional() }),
  "call.setMuted": z.strictObject({ muted: z.boolean() }),
  "call.hangUp": z.strictObject({}),
  "conversation.end": z.strictObject({}),
  "remoteLink.mint": z.strictObject({ user: userNameSchema.exactOptional() }),
  "page.focus": z.strictObject({}),
  "session.bind": z.strictObject({ sessionId: sessionIdSchema }),
} as const;

/** Each command's result schema, by name; `undefined` for a command whose ack carries no result. */
export const commandResultSchemas = {
  "call.start": z.strictObject({ sdpAnswer: z.string() }),
  "call.setMuted": z.undefined(),
  "call.hangUp": z.undefined(),
  "conversation.end": z.undefined(),
  "remoteLink.mint": z.strictObject({ id: z.string(), link: z.string(), expiresAt: z.string() }),
  "page.focus": z.strictObject({ focused: z.boolean() }),
  "session.bind": z.undefined(),
} as const;

/** The name of a command the bridge knows. */
export type CommandName = keyof typeof commandArgsSchemas;

/** Every command name, in the order the design lists them. */
export const COMMAND_NAMES = Object.keys(commandArgsSchemas) as readonly CommandName[];

/** The validated arguments of command `N` (a user name is trimmed). */
export type CommandArgs<N extends CommandName> = z.output<(typeof commandArgsSchemas)[N]>;

/** What command `N`'s ack carries as `result`; `undefined` when it carries none. */
export type CommandResult<N extends CommandName> = z.output<(typeof commandResultSchemas)[N]>;

/** Whether `name` is a command the bridge knows. */
export function isCommandName(name: string): name is CommandName {
  return Object.hasOwn(commandArgsSchemas, name);
}

/**
 * Why the bridge did not apply a command:
 * - `unknown-command`: no command has that name;
 * - `invalid-args`: the arguments do not fit the command's schema;
 * - `not-allowed`: this surface's role may never send it (or not over this transport);
 * - `not-allowed-now`: allowed, but not in the bridge's current state;
 * - `unavailable`: the feature it needs is not configured (voice, remote links);
 * - `failed`: the bridge tried and an upstream failed.
 */
export const REJECT_REASONS = [
  "unknown-command",
  "invalid-args",
  "not-allowed",
  "not-allowed-now",
  "unavailable",
  "failed",
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

/** Runtime schema of a {@link RejectReason}. */
export const rejectReasonSchema = z.enum(REJECT_REASONS);
