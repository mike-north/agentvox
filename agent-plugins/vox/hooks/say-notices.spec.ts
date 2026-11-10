/**
 * Pins the sandbox notice reader to the shared wire contract and the display specification.
 * This is not a snapshot: expected text, rejection cases and Unicode limits are written by intent.
 * @see ../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */
import { sayNoticeResponseSchema } from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import { formatSayNotice, parseSayNotice } from "./say-notices";

const NOTICE = { run: "run-1", sessionId: "caller", text: "Done.", outcome: "sent" } as const;

describe("strict notice mirror", () => {
  it("reads only the dedicated response and treats an empty response as no event", () => {
    expect(parseSayNotice(JSON.stringify({ notice: NOTICE }))).toEqual(NOTICE);
    expect(parseSayNotice(JSON.stringify({ notice: null }))).toBeNull();
  });
  it.each([
    {}, [], null, { notice: NOTICE, extra: true }, { notice: { ...NOTICE, extra: true } },
    { notice: { ...NOTICE, run: "" } }, { notice: { ...NOTICE, sessionId: "" } },
    { notice: { ...NOTICE, text: 42 } }, { notice: { ...NOTICE, outcome: "not-bound-session" } },
    { notice: { ...NOTICE, outcome: "played" } }, { notice: { type: "event", text: "other tool" } },
  ])("refuses a record the shared schema also rejects: %j", (raw) => {
    expect(sayNoticeResponseSchema.safeParse(raw).success).toBe(false);
    expect(parseSayNotice(JSON.stringify(raw))).toBeNull();
  });
  it.each(["sent", "no-live-call", "invalid-input"] as const)("reads the canonical %s record", (outcome) => {
    const raw = { notice: { ...NOTICE, outcome } };
    expect(sayNoticeResponseSchema.safeParse(raw).success).toBe(true);
    expect(parseSayNotice(JSON.stringify(raw))).toEqual(raw.notice);
  });
  it("refuses malformed JSON and inherited/missing fields", () => {
    expect(parseSayNotice("{notice:" )).toBeNull();
    expect(parseSayNotice('{"notice":{"run":"r","sessionId":"s","text":"x"}}')).toBeNull();
  });
});

it("normalizes line breaks, tabs and terminal controls without accepting markup as a styling instruction", () => {
  expect(formatSayNotice({ ...NOTICE, text: "  Done.\r\n\tNext.\u001b[31m\u0000 " })).toBe("🔊 Done. Next.[31m");
});
it("bounds the entire line in Unicode code points, replacing only a cut suffix", () => {
  expect(formatSayNotice({ ...NOTICE, text: "😀".repeat(238) })).toBe(`🔊 ${"😀".repeat(238)}`);
  expect(formatSayNotice({ ...NOTICE, text: "😀".repeat(239) })).toBe(`🔊 ${"😀".repeat(237)}…`);
});
it("keeps grounded refusal reasons in the same bounded line, including empty attempted text", () => {
  expect(formatSayNotice({ ...NOTICE, outcome: "invalid-input", text: " \n " })).toBe("🔇 Not spoken (invalid-input):");
  const line = formatSayNotice({ ...NOTICE, outcome: "no-live-call", text: "é".repeat(400) });
  expect(line.startsWith("🔇 Not spoken (no-live-call): ")).toBe(true);
  expect(Array.from(line)).toHaveLength(240);
  expect(line.endsWith("…")).toBe(true);
});
