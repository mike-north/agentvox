/** Wire data for a bound session to claim and acknowledge conversation context. */
import { z } from "zod";

/** A context row's opaque identity and text for one bound session. */
export const contextRowSchema = z.strictObject({ id: z.string().min(1).max(128), text: z.string() });
export type ContextRow = z.infer<typeof contextRowSchema>;

/** The session's request for a row, including whether all its surfaces can keep it invisible. */
export const contextClaimSchema = z.strictObject({ sessionId: z.string().min(1).max(128), compatible: z.boolean() });
export type ContextClaim = z.infer<typeof contextClaimSchema>;

/** The row claimed by the session, or null if none can be claimed. */
export const contextClaimedSchema = z.strictObject({ row: contextRowSchema.nullable() });

/** Whether the claimed row was stored unchanged in the session's main conversation. */
export const contextReceiptSchema = z.strictObject({ sessionId: z.string().min(1).max(128), id: z.string().min(1).max(128), stored: z.boolean() });
export type ContextReceipt = z.infer<typeof contextReceiptSchema>;

/** A session submitted a full request because its acknowledged context was no longer available. */
export const contextFallbackReasonSchema = z.enum(["plugin", "surface", "session", "receipt", "unavailable"]);
export type ContextFallbackReason = z.infer<typeof contextFallbackReasonSchema>;
export const contextFallbackSchema = z.strictObject({ sessionId: z.string().min(1).max(128), requestId: z.string().min(1).max(128), reason: contextFallbackReasonSchema });
export type ContextFallback = z.infer<typeof contextFallbackSchema>;
