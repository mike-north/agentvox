/** Safe classifications for the bridge's phone-link storage and signing failures. */
import { z } from "zod";

/** No upstream error text or identifiers cross the diagnostic boundary. */
export const phoneLinkFailureCauseSchema = z.enum(["credentials", "access-denied", "unreachable", "unknown"]);
export type PhoneLinkFailureCause = z.infer<typeof phoneLinkFailureCauseSchema>;

/** Failure classes recorded for mailbox operations, including locally rejected objects. */
export const mailboxFailureCauseSchema = phoneLinkFailureCauseSchema.or(z.enum(["not-found", "invalid-object"]));
export type MailboxFailureCause = z.infer<typeof mailboxFailureCauseSchema>;

/** Current credential resolution and the most recent mint failure in this bridge run. */
export const phoneLinkReadinessSchema = z.strictObject({
  credentials: phoneLinkFailureCauseSchema.nullable(),
  lastMintFailure: phoneLinkFailureCauseSchema.nullable(),
});
