/** Safe classifications for the bridge's phone-link storage and signing failures. */
import { z } from "zod";

/** No upstream error text or identifiers cross the diagnostic boundary. */
export const phoneLinkFailureCauseSchema = z.enum(["credentials", "access-denied", "unreachable", "unknown"]);
export type PhoneLinkFailureCause = z.infer<typeof phoneLinkFailureCauseSchema>;

/** Current credential resolution and the most recent mint failure in this bridge run. */
export const phoneLinkReadinessSchema = z.strictObject({
  credentials: phoneLinkFailureCauseSchema.nullable(),
  lastMintFailure: phoneLinkFailureCauseSchema.nullable(),
});
