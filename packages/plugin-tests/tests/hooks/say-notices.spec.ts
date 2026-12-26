/**
 * Exercises the plugin notice reader and display limits.
 * @see ../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */
import { describe, expect, it } from "vitest";
import { formatSayNotice } from "./say-notices";
import { parseSnapshot } from "./surface";

const NOTICE = { sessionId: "caller", text: "Done.", outcome: "sent" } as const;

describe("the poll answer's notices part", () => {
  const POLL = { run: "r", rev: 1, answers: [] };
  it("is optional, so an answer without notices is unchanged", () => {
    expect(parseSnapshot(JSON.stringify(POLL))?.notices).toBeUndefined();
  });
  it("carries the canonical list, of which the reader keeps the items it can vouch for", () => {
    const withNotices = { ...POLL, notices: [NOTICE, { ...NOTICE, outcome: "no-live-call" }] };
    expect(parseSnapshot(JSON.stringify(withNotices))?.notices).toEqual(withNotices.notices);
  });
  it("discards a notice with no recipient without dropping the poll", () => {
    const response = { ...POLL, notices: [{ ...NOTICE, sessionId: "" }, NOTICE] };
    expect(parseSnapshot(JSON.stringify(response))).toEqual({ ...POLL, notices: [NOTICE] });
  });
  it("drops an item it does not know and ignores a part that is not a list, never the answer", () => {
    const mixed = { ...POLL, notices: [{ ...NOTICE, outcome: "played" }, NOTICE, { ...NOTICE, extra: 1 }] };
    expect(parseSnapshot(JSON.stringify(mixed))?.notices).toEqual([NOTICE]);
    expect(parseSnapshot(JSON.stringify({ ...POLL, notices: { 0: NOTICE } }))).toEqual(POLL);
    expect(parseSnapshot(JSON.stringify({ ...POLL, notices: "none" }))).toEqual(POLL);
    expect(parseSnapshot(JSON.stringify({ ...POLL, notices: [{ outcome: "muted" }] }))?.notices).toBeUndefined();
  });
});

it("normalizes line breaks, tabs and terminal controls without accepting markup as a styling instruction", () => {
  expect(formatSayNotice({ ...NOTICE, text: "  Done.\r\n\tNext.\u001b[31m\u0000 " })).toBe("📨 Done. Next.[31m");
});
it("bounds the entire line in Unicode code points, replacing only a cut suffix", () => {
  expect(formatSayNotice({ ...NOTICE, text: "😀".repeat(238) })).toBe(`📨 ${"😀".repeat(238)}`);
  expect(formatSayNotice({ ...NOTICE, text: "😀".repeat(239) })).toBe(`📨 ${"😀".repeat(237)}…`);
});
it("keeps grounded refusal reasons in the same bounded line, including empty attempted text", () => {
  expect(formatSayNotice({ ...NOTICE, outcome: "no-live-call", text: " \n " })).toBe("🔇 Not spoken (no-live-call):");
  const line = formatSayNotice({ ...NOTICE, outcome: "no-live-call", text: "é".repeat(400) });
  expect(line.startsWith("🔇 Not spoken (no-live-call): ")).toBe(true);
  expect(Array.from(line)).toHaveLength(240);
  expect(line.endsWith("…")).toBe(true);
});
it("removes bidirectional and zero-width format characters but keeps what shapes text", () => {
  // U+202E reverses the rest of a line; U+2066 isolates it; U+200B and U+FEFF are invisible.
  expect(formatSayNotice({ ...NOTICE, text: "ab\u202ecd\u2066ef\u200bgh\ufeff" })).toBe("📨 abcdefgh");
  // The emoji joiner, a Persian word's non-joiner and a flag's tag run survive.
  expect(formatSayNotice({ ...NOTICE, text: "👩\u200d💻" })).toBe("📨 👩\u200d💻");
  expect(formatSayNotice({ ...NOTICE, text: "می\u200cخواهم" })).toBe("📨 می\u200cخواهم");
  const scotland = "🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}";
  expect(formatSayNotice({ ...NOTICE, text: scotland })).toBe(`📨 ${scotland}`);
});
