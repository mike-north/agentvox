/** The plugin's context answer parser follows the shared bridge contract. */
import { contextClaimedSchema, contextFallbackReasonSchema } from "@agtvox/contracts";
import { expect, it } from "vitest";
import { CONTEXT_FALLBACK_REASONS, parseContextClaim, rememberContextRow } from "./context-delivery";

it("uses the same fallback reasons as the shared contract", () => {
  expect(CONTEXT_FALLBACK_REASONS).toEqual(contextFallbackReasonSchema.options);
});

it("accepts a valid row and rejects extra fields that the shared schema rejects", () => {
  const valid = { row: { id: "r-1", text: "synthetic context" } };
  expect(contextClaimedSchema.safeParse(valid).success).toBe(true);
  expect(parseContextClaim(JSON.stringify(valid))).toEqual(valid.row);
  for (const malformed of [
    { row: { id: "r-1", text: "synthetic context", extra: true } },
    { row: { id: "r-1", text: "synthetic context" }, extra: true },
    { row: { id: "", text: "synthetic context" } },
  ]) {
    expect(contextClaimedSchema.safeParse(malformed).success).toBe(false);
    expect(parseContextClaim(JSON.stringify(malformed))).toBeNull();
  }
});


it("forgets the oldest receipt after the bounded context window fills", () => {
  const rows = new Map<string, string>();
  for (let i = 0; i <= 4_000; i += 1) rememberContextRow(rows, `row-${String(i)}`, `text-${String(i)}`);
  expect(rows.size).toBe(4_000);
  expect(rows.has("row-0")).toBe(false);
  expect(rows.get("row-4000")).toBe("text-4000");
});
