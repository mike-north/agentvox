/**
 * The voice data contract: the commands the bridge issues to the voice model's session (today
 * GPT-Live, over its sideband connection) as the conversation needs them.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import { z } from "zod";

/** Commands the router issues to the GPT-Live session (over the sideband connection). @public */
export type VoiceCommand =
  | { readonly kind: "thinking"; readonly content: string; readonly delegationId: string | null }
  | { readonly kind: "commentary"; readonly content: string; readonly delegationId: string | null }
  | { readonly kind: "instructions"; readonly content: string; readonly delegationId: string | null };

/** Runtime schema of a {@link VoiceCommand}. @public */
export const voiceCommandSchema = z.object({
  kind: z.enum(["thinking", "commentary", "instructions"]),
  content: z.string(),
  delegationId: z.string().nullable(),
});
