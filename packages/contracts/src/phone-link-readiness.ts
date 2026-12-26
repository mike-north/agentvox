/** Safe classifications for the bridge's phone-link storage and signing failures. */
import { z } from "zod";

/** No upstream error text or identifiers cross the diagnostic boundary. @public */
export const phoneLinkFailureCauseSchema = z.enum(["credentials", "access-denied", "unreachable", "unknown"]);
/** A safe classification of a phone-link storage or signing failure ({@link phoneLinkFailureCauseSchema}). @public */
export type PhoneLinkFailureCause = z.infer<typeof phoneLinkFailureCauseSchema>;

/** Current credential resolution and the most recent mint failure in this bridge run. @public */
export const phoneLinkReadinessSchema = z.strictObject({
  credentials: phoneLinkFailureCauseSchema.nullable(),
  lastMintFailure: phoneLinkFailureCauseSchema.nullable(),
  /** Public policy and the amount of signed route time currently available to the phone. */
  rejoin: z.strictObject({
    configuredMinutes: z.number().nonnegative(),
    effectiveMs: z.number().nonnegative().nullable(),
    limited: z.boolean(),
  }).exactOptional(),
});
