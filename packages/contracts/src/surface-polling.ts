/** Wire shapes for a polling surface, with display-only notices isolated from state and answers. */
import { z } from "zod";
import { ackEnvelopeSchema, rejectedEnvelopeSchema, type AckEnvelope, type RejectedEnvelope } from "./surface-envelopes.js";
import { bridgeStateSchema, type BridgeState } from "./surface-state.js";
import type { SayNotice } from "./say-notice.js";

/** One command's answer, numbered so a poll can say it has processed it. @public */
export interface PollingAnswer {
  /** Position in the sending surface's answers for this bridge run; the first is 1. */
  readonly seq: number;
  readonly envelope: AckEnvelope | RejectedEnvelope;
}

/** What a poll returns. @public */
export interface PollingSnapshot {
  readonly run: string;
  readonly rev: number;
  /** The state for the caller's role; absent when the caller already holds this run's `rev`. */
  readonly state?: BridgeState;
  /** Every answer for this surface above the caller's `seen`, oldest first. */
  readonly answers: readonly PollingAnswer[];
  /** Transient say hand-offs for the caller's own session; present only when there are any. */
  readonly notices?: readonly SayNotice[];
}

/** A direct command answer or one carried on the polling queue. @public */
export const surfaceAnswerSchema = z.union([ackEnvelopeSchema, rejectedEnvelopeSchema]);

/** The poll state and answers must be valid even if a peer sends notices of a newer format. @public */
export const receivedPollingSnapshotSchema = z.strictObject({
  run: z.string(),
  rev: z.int().nonnegative(),
  state: bridgeStateSchema.exactOptional(),
  answers: z.array(z.strictObject({ seq: z.int().nonnegative(), envelope: surfaceAnswerSchema })),
  notices: z.unknown().optional(),
});
