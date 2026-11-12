/** Validates the context-delivery wire data and the host's stored-row receipt. */

/** One row addressed to this session by the bridge. */
export interface ContextRow {
  readonly id: string;
  readonly text: string;
}

/** Reasons a request carries the full quotation; shared with the bridge's wire contract. */
export const CONTEXT_FALLBACK_REASONS = ["plugin", "surface", "session", "receipt", "unavailable"] as const;
export type ContextFallbackReason = (typeof CONTEXT_FALLBACK_REASONS)[number];

/** Reads a context claim answer without trusting malformed bridge data. */
export function parseContextClaim(text: string): ContextRow | null {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || !("row" in value) || Object.keys(value).length !== 1) return null;
    const row = value.row;
    if (typeof row !== "object" || row === null || !("id" in row) || !("text" in row) || Object.keys(row).length !== 2) return null;
    if (typeof row.id !== "string" || row.id.length === 0 || row.id.length > 128 || typeof row.text !== "string") return null;
    return { id: row.id, text: row.text };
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
