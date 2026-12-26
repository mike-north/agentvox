/** Private socket endpoints shared by the bridge and shell session clients. */
import { z } from "zod";

/** Start a shell session, learn how its start went, and end it. @public */
export const SHELL_LIFECYCLE_PATHS = {
  start: "/api/shell/start",
  "start-result": "/api/shell/start-result",
  end: "/api/shell/end",
} as const;
/** Mints the phone invitation for a starting shell session. @public */
export const SHELL_INVITATION_PATH = "/api/shell/invitation";
/** Answers with {@link shellStatusSchema}. @public */
export const SHELL_STATUS_PATH = "/api/shell/status";
/** The shell session's current listener and queue state, when one is bound. @public */
export const shellStatusSchema = z.object({
  shell: z.object({ id: z.string(), waiting: z.boolean(), queued: z.number().int() }).nullable(),
});
/** Waits for the shell session's next request or reply notice. @public */
export const LISTEN_PATH = "/api/tools/listen";
/** The two steps by which a listener proves it still owns a leased delivery before and after printing it. @public */
export const LISTEN_DELIVERY_PATHS = {
  validate: "/api/tools/listen/validate",
  output: "/api/tools/listen/output",
} as const;
/** Takes the receipt that completes a leased delivery. @public */
export const LISTEN_RECEIPT_PATH = "/api/tools/listen/receipt";
