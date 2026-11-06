/**
 * Runtime-validated parsing of the GPT-Live data-channel events the companion page cares about.
 *
 * The data channel (`oai-events`) carries many event types, including nested Responses events;
 * anything not listed here is ignored (parsed as `null`) rather than treated as an error, so new
 * server event types never break the page.
 *
 * @see https://developers.openai.com/api/docs/guides/voice-webrtc?api=live
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import { z } from "zod";

const transcriptDeltaFields = {
  delta: z.string(),
  start_ms: z.number(),
  end_ms: z.number(),
};

const voiceChannelEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session.started"), session: z.object({ id: z.string() }).optional() }),
  z.object({ type: z.literal("session.closed"), reason: z.string().optional() }),
  z.object({ type: z.literal("session.input_transcript.delta"), ...transcriptDeltaFields }),
  z.object({ type: z.literal("session.output_transcript.delta"), ...transcriptDeltaFields }),
  z.object({ type: z.literal("session.input_audio.muted") }),
  z.object({ type: z.literal("session.input_audio.unmuted") }),
  z.object({ type: z.literal("error"), error: z.object({ message: z.string() }) }),
]);

/** A data-channel event the page reacts to. */
export type VoiceChannelEvent = z.infer<typeof voiceChannelEventSchema>;

/** Parses one data-channel message; `null` for malformed JSON or event types the page ignores. */
export function parseVoiceChannelEvent(data: unknown): VoiceChannelEvent | null {
  if (typeof data !== "string") return null;
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return null;
  }
  const result = voiceChannelEventSchema.safeParse(json);
  return result.success ? result.data : null;
}

/** Client commands the page sends on the data channel. */
export type VoiceChannelCommand =
  | { readonly type: "session.close" }
  | { readonly type: "session.input_audio.mute" }
  | { readonly type: "session.input_audio.unmute" };
