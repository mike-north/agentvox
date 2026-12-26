/** Wire data for a bound session to claim and acknowledge conversation context. */
import { z } from "zod";

/** A context row's opaque identity and text for one bound session. @public */
export const contextRowSchema = z.strictObject({ id: z.string().min(1).max(128), text: z.string() });
/** One row of conversation context for a bound session: its opaque id and its text ({@link contextRowSchema}). @public */
export type ContextRow = z.infer<typeof contextRowSchema>;

/** The session's request for a row, including whether all its surfaces can keep it invisible. @public */
export const contextClaimSchema = z.strictObject({ sessionId: z.string().min(1).max(128), compatible: z.boolean() });
/** A bound session's request for its next context row ({@link contextClaimSchema}). @public */
export type ContextClaim = z.infer<typeof contextClaimSchema>;

/** The row claimed by the session, or null if none can be claimed. @public */
export const contextClaimedSchema = z.strictObject({ row: contextRowSchema.nullable() });

/** Whether the claimed row was stored unchanged in the session's main conversation. @public */
export const contextReceiptSchema = z.strictObject({ sessionId: z.string().min(1).max(128), id: z.string().min(1).max(128), stored: z.boolean() });
/** A session's report of whether it stored a claimed context row unchanged ({@link contextReceiptSchema}). @public */
export type ContextReceipt = z.infer<typeof contextReceiptSchema>;

/** A session submitted a full request because its acknowledged context was no longer available. @public */
export const contextFallbackReasonSchema = z.enum(["plugin", "surface", "session", "receipt", "unavailable"]);
/** Why a session submitted a full request instead of relying on context it had acknowledged ({@link contextFallbackReasonSchema}). @public */
export type ContextFallbackReason = z.infer<typeof contextFallbackReasonSchema>;
/** A session's report that it submitted a full request because its acknowledged context was no longer available: the session, the request and the reason. @public */
export const contextFallbackSchema = z.strictObject({ sessionId: z.string().min(1).max(128), requestId: z.string().min(1).max(128), reason: contextFallbackReasonSchema });
/** A report that a session fell back to a full request ({@link contextFallbackSchema}). @public */
export type ContextFallback = z.infer<typeof contextFallbackSchema>;
