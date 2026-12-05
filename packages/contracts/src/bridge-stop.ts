/**
 * The contract of stopping the bridge: the body `vox stop` posts to `POST /api/bridge/stop` and
 * the answers the bridge gives. It is a human's command, not an agent capability, so it has no
 * MCP tool; the bridge and the `vox` CLI are the only two sides of this boundary.
 *
 * Stopping is refused while a call is not idle, because the call may be someone's live
 * conversation; the caller must say it means to end the call too (`hangUp`).
 */
import { z } from "zod";

/** Where `vox stop` asks the bridge to exit. */
export const BRIDGE_STOP_PATH = "/api/bridge/stop";

/**
 * What `vox stop` asks. `hangUp` says the caller accepts ending a call that is up or on its way;
 * without it a call that is not idle makes the bridge refuse. An empty body means `{}`.
 */
export const stopBridgeRequestSchema = z.strictObject({ hangUp: z.boolean().exactOptional() }).default({});

export type StopBridgeRequest = z.output<typeof stopBridgeRequestSchema>;

/**
 * Why a call blocks stopping: the call's phase (`connecting`, `live` or `ending`), or `placed`
 * when a call was placed from the session and is waiting for a page to start it.
 */
export const STOP_BLOCKING_PHASES = ["connecting", "live", "ending", "placed"] as const;

export type StopBlockingPhase = (typeof STOP_BLOCKING_PHASES)[number];

/**
 * The bridge's answer: `stopping` (HTTP 200) when it will exit once this answer is written, or
 * `call-not-idle` (HTTP 409) when a call blocks the stop and nothing was stopped. `session` is
 * the label of the Claude Code session the bridge is bound to, which holds the call; null when
 * none is bound. `pid` identifies the process whose exit the CLI waits for. Older bridges omit it.
 */
export const stopBridgeResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ ok: z.literal(true), outcome: z.literal("stopping"), pid: z.number().int().positive().max(2_147_483_647).exactOptional() }),
  z.strictObject({
    ok: z.literal(false),
    outcome: z.literal("call-not-idle"),
    phase: z.enum(STOP_BLOCKING_PHASES),
    session: z.string().nullable(),
  }),
]);

export type StopBridgeResponse = z.output<typeof stopBridgeResponseSchema>;
