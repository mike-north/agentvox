/**
 * Where a scenario gets the wording of the bridge's hand-over notes: from the checkout under test,
 * the one source the bridge and the voice model's instructions both read, so a scenario never
 * carries a copy of a phrase that could drift from the product's.
 *
 * Responsible for locating and validating that module's phrase table, nothing else. The module
 * imports nothing, so loading its source directly needs no build of the checkout. A checkout that
 * has no such module (a bridge from before queued hand-over notes existed) yields null, and the
 * scenario fails its note checks instead of guessing at the wording.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** The key phrases of the hand-over notes (`HANDOVER_NOTE_PHRASES` in the bridge's `handover-notes.ts`). */
export interface HandoverNotePhrases {
  /** The session took the request at once. */
  readonly working: string;
  /** Work already in progress is ahead of the request. */
  readonly queued: string;
  /** A request that was queued has been taken up. */
  readonly started: string;
  /** The line, in the voice model's first person, that acknowledges a queued request. */
  readonly queuedAcknowledgement: string;
}

/** Path of the notes module within a checkout. */
export const HANDOVER_NOTES_SOURCE = "packages/server/src/claude/handover-notes.ts";

function isPhrases(value: unknown): value is HandoverNotePhrases {
  if (typeof value !== "object" || value === null) return false;
  const table = value as Record<string, unknown>;
  return (["working", "queued", "started", "queuedAcknowledgement"] as const).every((key) => typeof table[key] === "string" && table[key] !== "");
}

/** The checkout's hand-over note phrases, or null when it has none. */
export async function loadHandoverPhrases(checkout: string): Promise<HandoverNotePhrases | null> {
  const current = join(checkout, HANDOVER_NOTES_SOURCE);
  const file = existsSync(current) ? current : join(checkout, "packages/server/src/core/handover-notes.ts");
  if (!existsSync(file)) return null;
  const loaded = (await import(pathToFileURL(file).href)) as { HANDOVER_NOTE_PHRASES?: unknown };
  return isPhrases(loaded.HANDOVER_NOTE_PHRASES) ? loaded.HANDOVER_NOTE_PHRASES : null;
}
