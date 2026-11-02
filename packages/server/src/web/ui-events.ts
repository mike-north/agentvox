/**
 * Runtime-validated parsing of the server's `/api/events` stream into {@link UiEvent}s.
 *
 * The schema mirrors `UiEvent` in `core/contracts.ts`; the assignment in {@link parseUiEvent}
 * makes the compiler fail if the two drift apart.
 */
import { z } from "zod";
import type { UiEvent } from "../core/contracts.js";

const whiteboardSchema = z.object({
  title: z.string(),
  summary: z.string(),
  markdown: z.string().nullable(),
  mermaid: z.string().nullable(),
  updatedAt: z.string(),
});

/** Runtime schema of the bridge status (`ServerStatus`); also validates the status a phone reads from the mailbox. */
export const serverStatusSchema = z.object({
  boundSession: z
    .object({ label: z.string(), cwd: z.string().nullable(), sessionId: z.string().nullable() })
    .nullable(),
  voiceConnected: z.boolean(),
  voiceMuted: z.boolean(),
  activeDelegationId: z.string().nullable(),
  pendingPermission: z
    .object({ requestId: z.string(), toolName: z.string(), description: z.string() })
    .nullable(),
  hooksSeen: z.boolean(),
  mailbox: z
    .object({
      pending: z.object({ id: z.string(), link: z.string(), expiresAt: z.string() }).nullable(),
      remoteLive: z.boolean(),
    })
    .nullable(),
});

const uiEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("status"), status: serverStatusSchema }),
  z.object({
    kind: z.literal("caption"),
    role: z.enum(["user", "assistant"]),
    text: z.string(),
    final: z.boolean(),
  }),
  z.object({ kind: z.literal("whiteboard"), board: whiteboardSchema.nullable() }),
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
