/**
 * The UI event contract: what the bridge pushes to the companion page over its event stream
 * (`/api/events`, one JSON `UiEvent` per SSE `data:` payload), and the runtime parsing the page
 * applies to each payload.
 *
 * The schema mirrors {@link UiEvent}; the assignment in {@link parseUiEvent} makes the compiler
 * fail if the two drift apart.
 *
 * @see https://html.spec.whatwg.org/multipage/server-sent-events.html
 */
import { z } from "zod";
import { serverStatusSchema, type ServerStatus } from "./status.js";

/** State pushed to the browser companion over its event stream. */
export type UiEvent =
  | { readonly kind: "status"; readonly status: ServerStatus }
  | { readonly kind: "caption"; readonly role: "user" | "assistant"; readonly text: string; readonly final: boolean }
  | { readonly kind: "log"; readonly level: "info" | "warn" | "error"; readonly message: string }
  /**
   * Liveness beat sent to each subscriber every `everyMs` while the stream is otherwise idle,
   * so the page can tell a healthy quiet stream from a dead one. `at` is wall-clock ms.
   */
  | { readonly kind: "heartbeat"; readonly at: number; readonly everyMs: number }
  /**
   * The page's call was ended by the bridge: from the terminal side (the status bar's
   * Disconnect), by the voice agent because the user asked it to hang up, or because a phone
   * opened a remote link and the call moved to it. The page drops its media and shows itself as
   * finished; the tab has nothing further to do.
   */
  | {
      readonly kind: "call";
      readonly state: "ended-by-terminal" | "ended-by-agent" | "moved-to-phone";
    };

/** Runtime schema of one {@link UiEvent}. */
export const uiEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("status"), status: serverStatusSchema }),
  z.object({
    kind: z.literal("caption"),
    role: z.enum(["user", "assistant"]),
    text: z.string(),
    final: z.boolean(),
  }),
  z.object({ kind: z.literal("log"), level: z.enum(["info", "warn", "error"]), message: z.string() }),
  z.object({ kind: z.literal("heartbeat"), at: z.number(), everyMs: z.number().positive() }),
  z.object({ kind: z.literal("call"), state: z.enum(["ended-by-terminal", "ended-by-agent", "moved-to-phone"]) }),
]);

/** Parses one SSE `data:` payload; `null` when it is not a valid {@link UiEvent}. */
export function parseUiEvent(data: string): UiEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return null;
  }
  const result = uiEventSchema.safeParse(json);
  if (!result.success) return null;
  const event: UiEvent = result.data;
  return event;
}
