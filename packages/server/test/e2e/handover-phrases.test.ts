/**
 * Tests for how a scenario reads the hand-over note phrases from the checkout under test: the
 * phrase table is loaded from the checkout's own module, and a checkout without one (or with a
 * malformed one) yields null rather than a guess.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HANDOVER_NOTES_SOURCE, loadHandoverPhrases } from "../../e2e/harness/handover-phrases.js";

let checkout: string;

beforeEach(() => {
  checkout = mkdtempSync(join(tmpdir(), "agentvox-phrases-"));
});
afterEach(() => {
  rmSync(checkout, { recursive: true, force: true });
});

function writeNotes(source: string): void {
  const file = join(checkout, HANDOVER_NOTES_SOURCE);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
}

describe("loadHandoverPhrases", () => {
  it("returns the checkout's own phrase table", async () => {
    writeNotes(`export const HANDOVER_NOTE_PHRASES = { working: "w", queued: "q", started: "s", queuedAcknowledgement: "qa" } as const;`);
    expect(await loadHandoverPhrases(checkout)).toEqual({ working: "w", queued: "q", started: "s", queuedAcknowledgement: "qa" });
  });

  it("returns null for a checkout from before the notes had phrases (no module)", async () => {
    expect(await loadHandoverPhrases(checkout)).toBeNull();
  });

  it("returns null when the table lacks a phrase", async () => {
    writeNotes(`export const HANDOVER_NOTE_PHRASES = { working: "w", queued: "q", started: "s" };`);
    expect(await loadHandoverPhrases(checkout)).toBeNull();
  });
});
