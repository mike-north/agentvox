/** Private socket endpoints shared by the bridge and shell session clients. */
import { z } from "zod";

export const SHELL_LIFECYCLE_PATHS = {
  start: "/api/shell/start",
  "start-result": "/api/shell/start-result",
  end: "/api/shell/end",
} as const;
export const SHELL_INVITATION_PATH = "/api/shell/invitation";
export const SHELL_STATUS_PATH = "/api/shell/status";
/** The shell session's current listener and queue state, when one is bound. */
export const shellStatusSchema = z.object({
  shell: z.object({ id: z.string(), waiting: z.boolean(), queued: z.number().int() }).nullable(),
});
export const LISTEN_PATH = "/api/tools/listen";
export const LISTEN_DELIVERY_PATHS = {
  validate: "/api/tools/listen/validate",
  output: "/api/tools/listen/output",
} as const;
export const LISTEN_RECEIPT_PATH = "/api/tools/listen/receipt";
