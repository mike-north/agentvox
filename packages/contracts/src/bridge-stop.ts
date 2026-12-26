/**
 * The contract of stopping the bridge: the body `vox stop` posts to `POST /api/bridge/stop` and
 * the answers the bridge gives. It is a human's command, not an agent capability, so it has no
 * MCP tool; the bridge and the `vox` CLI are the only two sides of this boundary.
 *
 * Stopping is refused while a call is not idle, because the call may be someone's live
 * conversation; the caller must say it means to end the call too (`hangUp`).
 */
import { z } from "zod";

/** Where `vox stop` asks the bridge to exit. @public */
export const BRIDGE_STOP_PATH = "/api/bridge/stop";

/**
 * What `vox stop` asks. `hangUp` says the caller accepts ending a call that is up or on its way;
 * without it a call that is not idle makes the bridge refuse. An empty body means `{}`.
 *
 * @public
 */
export const stopBridgeRequestSchema = z.strictObject({ hangUp: z.boolean().exactOptional() }).default({});

/** The body of a `vox stop` request once {@link stopBridgeRequestSchema} has parsed it; an empty body parses to `{}`. @public */
export type StopBridgeRequest = z.output<typeof stopBridgeRequestSchema>;

/**
 * Why a call blocks stopping: the call's phase (`connecting`, `live` or `ending`), or `placed`
 * when a call was placed from the session and is waiting for a page to start it.
 *
 * @public
 */
export const STOP_BLOCKING_PHASES = ["connecting", "live", "awaiting-rejoin", "ending", "placed"] as const;

/** One of {@link STOP_BLOCKING_PHASES}: the state of the call that makes the bridge refuse to stop. @public */
export type StopBlockingPhase = (typeof STOP_BLOCKING_PHASES)[number];

/**
 * What a shell call may not have heard before a stop hung it up: whether the closing notice
 * (what became of each of its requests) was not confirmed by the voice transcript, and how many
 * requests made during the notice had their refusal go unconfirmed. `replies` counts the agent's
 * replies the bridge was holding for the call and could not confirm it said; it is present only
 * above zero, so a stop with none answers in the form that versions without the field accept.
 * Confirmation is transcript evidence of what the voice model said; the bridge has no receipt
 * from the listener.
 *
 * @public
 */
export const stopUnconfirmedSpeechSchema = z.strictObject({
  notice: z.boolean(),
  refusals: z.number().int().nonnegative(),
  replies: z.number().int().positive().exactOptional(),
});

/** What a shell call may not have heard before a stop hung it up, as {@link stopUnconfirmedSpeechSchema} parses it. @public */
export type StopUnconfirmedSpeech = z.output<typeof stopUnconfirmedSpeechSchema>;

/**
 * The bridge's answer: `stopping` (HTTP 200) when it will exit once this answer is written, or
 * `call-not-idle` (HTTP 409) when a call blocks the stop and nothing was stopped. `session` is
 * the label of the Claude Code session the bridge is bound to, which holds the call; null when
 * none is bound. `pid` identifies the process whose exit the CLI waits for. Older bridges omit it.
 * `unconfirmed` is present on `stopping` only when the stop's wait for a shell call's closing
 * speech ran out with some of it unconfirmed.
 *
 * @public
 */
export const stopBridgeResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    ok: z.literal(true),
    outcome: z.literal("stopping"),
    pid: z.number().int().positive().max(2_147_483_647).exactOptional(),
    unconfirmed: stopUnconfirmedSpeechSchema.exactOptional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    outcome: z.literal("call-not-idle"),
    phase: z.enum(STOP_BLOCKING_PHASES),
    session: z.string().nullable(),
  }),
]);

/** The bridge's answer to a stop request, as {@link stopBridgeResponseSchema} parses it: `stopping` or `call-not-idle`. @public */
export type StopBridgeResponse = z.output<typeof stopBridgeResponseSchema>;
