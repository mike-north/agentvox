/** Failure classes recorded for mailbox operations, without upstream diagnostic text. */
import { z } from "zod";
import { phoneLinkFailureCauseSchema } from "./phone-link-readiness.js";

/** Includes the narrower mint failure vocabulary and locally rejected objects. */
export const mailboxFailureCauseSchema = phoneLinkFailureCauseSchema.or(z.enum(["not-found", "invalid-object"]));
export type MailboxFailureCause = z.infer<typeof mailboxFailureCauseSchema>;
