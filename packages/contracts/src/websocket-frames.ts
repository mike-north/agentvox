/**
 * WebSocket framing around the surface envelopes: the bridge's heartbeat frame and the close codes
 * the bridge uses when it ends one surface's connection. These are a transport concern, not part
 * of the surface contract, so other transports (polling, the mailbox) never see them.
 *
 * @see https://www.rfc-editor.org/rfc/rfc6455#section-7.4.2 (4000 to 4999 are for applications)
 */
import { z } from "zod";
import { bridgeEnvelopeSchema, receivedBridgeEnvelopeSchema, type BridgeEnvelope } from "./surface-envelopes.js";

/** A liveness frame the bridge sends every `everyMs`, so a surface can tell a quiet link from a dead one. @public */
export interface HeartbeatFrame {
  readonly type: "heartbeat";
  readonly everyMs: number;
}

/** Anything the bridge sends on a surface's WebSocket: an envelope or a heartbeat. @public */
export type BridgeFrame = BridgeEnvelope | HeartbeatFrame;

/** Runtime schema of a {@link BridgeFrame}. @public */
export const bridgeFrameSchema = z.union([
  bridgeEnvelopeSchema,
  z.strictObject({ type: z.literal("heartbeat"), everyMs: z.number().int().positive() }),
]);

/**
 * Runtime schema of a {@link BridgeFrame} as a surface reads it: {@link bridgeFrameSchema} with
 * a tolerant `call.ended` (see {@link receivedBridgeEnvelopeSchema}). Use it where frames are
 * received; the strict one stays the definition of what the bridge may send.
 *
 * @public
 */
export const receivedBridgeFrameSchema = z.union([
  receivedBridgeEnvelopeSchema,
  z.strictObject({ type: z.literal("heartbeat"), everyMs: z.number().int().positive() }),
]);

/**
 * Why the bridge closed a surface's connection: `protocol`, its `hello` named a protocol the
 * bridge does not speak; `noHello`, it sent something else first or nothing in time;
 * `invalidFrame`, a frame was not JSON or not an envelope. An oversized frame closes with the
 * standard 1009 instead.
 *
 * @public
 */
export const SOCKET_CLOSE = { protocol: 4001, noHello: 4002, invalidFrame: 4003 } as const;
