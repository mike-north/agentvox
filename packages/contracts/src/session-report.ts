/** A session's own private inbox identity; credentials never belong in public surface state. */
import { z } from "zod";

/** The complete information a local session hands to the bridge to identify its inbox. @public */
export const sessionReportSchema = z.strictObject({
  sessionId: z.string().min(1).max(128),
  cwd: z.string().min(1).max(4096),
  socketPath: z.string().min(1).max(4096),
  token: z.string().min(1).max(4096),
  sequence: z.number().int().nonnegative(),
});
/** What a local session hands the bridge to identify its inbox ({@link sessionReportSchema}). @public */
export type SessionReport = z.infer<typeof sessionReportSchema>;

/** A conversation ending on its inbox; late retirements cannot affect a successor. @public */
export const sessionRetirementSchema = z.strictObject({
  sessionId: z.string().min(1).max(128),
  socketPath: z.string().min(1).max(4096),
  sequence: z.number().int().nonnegative(),
});
/** A session's notice that its conversation ended on its inbox ({@link sessionRetirementSchema}). @public */
export type SessionRetirement = z.infer<typeof sessionRetirementSchema>;
