/**
 * Defines and authenticates the rejoin slots shared by the bridge and phone. The call key
 * protects the outer exchange, the attempt's reply key protects replacement SDP and proof,
 * and attempt zero is reserved for a call-wide ending. Acceptance policy belongs to the bridge.
 */
import { z } from "zod";
import { fromBase64Url, open, seal, toBase64Url } from "./crypto.js";
import { keyTextSchema } from "./link.js";

/** Fixed categories and bounded elapsed times keep diagnostics free of user content. */
export const rejoinReasonSchema = z.enum(["peer-failed", "peer-disconnected", "offline", "hidden", "status-awaiting-rejoin", "reload"]);
export type RejoinReason = z.infer<typeof rejoinReasonSchema>;
export const transitionSchema = z.strictObject({
  state: z.enum(["new", "connecting", "connected", "disconnected", "failed", "closed", "checking", "completed", "hidden", "visible", "offline", "online"]),
  source: z.enum(["peer", "ice", "visibility", "network"]),
  ms: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type PhoneTransition = z.infer<typeof transitionSchema>;

const attemptSchema = z.number().int().positive();
const offerSchema = z.strictObject({
  attempt: attemptSchema,
  sdp: z.string().refine((sdp) => sdp.trim() !== ""),
  claim: keyTextSchema,
  replyKey: keyTextSchema,
  reason: rejoinReasonSchema.optional(),
  transitions: z.array(transitionSchema).max(12).optional(),
});
export type RejoinOffer = z.infer<typeof offerSchema>;

/** Call-wide outcomes can be read by the holder after the final status has been erased. */
export const rejoinDispositionSchema = z.enum(["expired", "revoked", "continued", "ended", "voice-expired"]);
export type RejoinDisposition = z.infer<typeof rejoinDispositionSchema>;

/** The answer encodes continuation as a revoked claim with `continued: true`. */
const terminalRefusalSchema = rejoinDispositionSchema.exclude(["continued"]);

/** An attempt may fail transiently, lose its proof, or learn that the whole call ended. */
const refusalSchema = z.enum([...terminalRefusalSchema.options, "bad-claim", "busy", "failed-start"]);
export type RejoinRefusal = z.infer<typeof refusalSchema>;

const responseSchema = z.strictObject({
  attempt: z.number().int().nonnegative(),
  outcome: z.union([
    z.strictObject({ accepted: z.string() }),
    z.strictObject({ refused: refusalSchema, continued: z.literal(true).optional() }),
  ]),
}).refine(({ attempt, outcome }) => attempt !== 0 || ("refused" in outcome && terminalRefusalSchema.safeParse(outcome.refused).success));
export type RejoinResponse = z.infer<typeof responseSchema>;

const answerSchema = z.strictObject({ sdp: z.string().min(1), claim: keyTextSchema });
type RejoinAnswer = z.infer<typeof answerSchema>;

/** A rejoin offer can only be made by a holder of the sealed call channel. */
export function sealRejoinOffer(key: Uint8Array, id: string, offer: RejoinOffer): Promise<Uint8Array> {
  return seal(key, `${id}/rejoin`, JSON.stringify(offer));
}

/** Opens only a well-formed offer for this call and slot. */
export async function openRejoinOffer(key: Uint8Array, id: string, body: Uint8Array): Promise<RejoinOffer> {
  return offerSchema.parse(JSON.parse(await open(key, `${id}/rejoin`, body)));
}

/** Seals the disposition for readers of the call channel. */
export function sealRejoinResponse(key: Uint8Array, id: string, answer: RejoinResponse): Promise<Uint8Array> {
  return seal(key, `${id}/rejoin-answer`, JSON.stringify(answer));
}

/** Opens the disposition and its attempt number before inspecting any accepted answer. */
export async function openRejoinResponse(key: Uint8Array, id: string, body: Uint8Array): Promise<RejoinResponse> {
  return responseSchema.parse(JSON.parse(await open(key, `${id}/rejoin-answer`, body)));
}

/** Only the attempt that receives the replacement SDP can read its next proof. */
export async function sealRejoinAnswer(key: Uint8Array, id: string, attempt: number, answer: RejoinAnswer): Promise<string> {
  return toBase64Url(await seal(key, `${id}/rejoin-answer/${String(attempt)}`, JSON.stringify(answer)));
}

/** Authenticates the SDP and proof together, scoped to the requesting attempt. */
export async function openRejoinAnswer(key: Uint8Array, id: string, attempt: number, body: string): Promise<RejoinAnswer> {
  return answerSchema.parse(JSON.parse(await open(key, `${id}/rejoin-answer/${String(attempt)}`, fromBase64Url(body))));
}
