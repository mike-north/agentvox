/** Failure classes recorded for mailbox operations, without upstream diagnostic text. */
import { z } from "zod";
import { phoneLinkFailureCauseSchema } from "./phone-link-readiness.js";

/** Includes the narrower mint failure vocabulary and locally rejected objects. @public */
export const mailboxFailureCauseSchema = phoneLinkFailureCauseSchema.or(z.enum(["not-found", "invalid-object"]));
/** A failure class recorded for a mailbox operation ({@link mailboxFailureCauseSchema}). @public */
export type MailboxFailureCause = z.infer<typeof mailboxFailureCauseSchema>;
