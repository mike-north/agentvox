/** Reads claimed context and verifies the host's acknowledgement of a stored row. */
import type { ContextFallbackReason, ContextRow } from "@agtvox/contracts";
import { contextClaimedSchema } from "./contracts.generated.js";

export type { ContextFallbackReason, ContextRow };

/** Reads a context claim answer without trusting malformed bridge data. */
export function parseContextClaim(text: string): ContextRow | null {
  try {
    const value: unknown = JSON.parse(text);
    const result = contextClaimedSchema.safeParse(value);
    return result.success ? result.data.row : null;
  } catch {
    return null;
  }
}

/** A receipt is positive only for the complete, unchanged, hidden user row. */
export function storedContext(result: unknown, text: string): boolean {
  if (typeof result !== "object" || result === null || !("message" in result)) return false;
  const message = result.message;
  if (typeof message !== "object" || message === null || !("type" in message) || message.type !== "user" ||
    !("isMeta" in message) || message.isMeta !== true || !("content" in message) || !Array.isArray(message.content) ||
    message.content.length !== 1) return false;
  const block: unknown = message.content[0];
  return typeof block === "object" && block !== null && "type" in block && block.type === "text" && "text" in block && block.text === text;
}

/** Retains recent receipts; an evicted row makes its request carry the full quotation. */
export function rememberContextRow(rows: Map<string, string>, id: string, text: string): void {
  rows.set(id, text);
  while (rows.size > 4_000) {
    const oldest = rows.keys().next().value;
    if (oldest === undefined) break;
    rows.delete(oldest);
  }
}
