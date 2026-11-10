/**
 * Pins the sandbox notice reader to the shared wire contract and the display specification.
 * This is not a snapshot: expected text, rejection cases and Unicode limits are written by intent.
 * @see ../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */
import {
  SAY_NOTICE_OUTCOMES as CANONICAL_OUTCOMES,
  sayNoticeSchema,
  sayNoticesSchema,
} from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import {
  SAY_NOTICE_KEYS,
  SAY_NOTICE_OUTCOMES,
  formatSayNotice,
} from "./say-notices";
import { SAY_NOTICE_SHAPE, matches, parseSnapshot } from "./surface";

const NOTICE = { sessionId: "caller", text: "Done.", outcome: "sent" } as const;

describe("the mirror is pinned to the shared contract", () => {
  it("lists exactly the canonical outcomes and record keys", () => {
    expect([...SAY_NOTICE_OUTCOMES]).toEqual([...CANONICAL_OUTCOMES]);
    expect([...SAY_NOTICE_KEYS].sort()).toEqual(Object.keys(sayNoticeSchema.shape).sort());
  });
  it("reads each canonical outcome and refuses what the schema refuses", () => {
    for (const outcome of CANONICAL_OUTCOMES) {
      expect(sayNoticeSchema.safeParse({ ...NOTICE, outcome }).success).toBe(true);
      expect(matches(SAY_NOTICE_SHAPE, { ...NOTICE, outcome })).toBe(true);
    }
    for (const raw of [
      { ...NOTICE, outcome: "invalid-input" }, { ...NOTICE, outcome: "played" }, { ...NOTICE, extra: true },
      { ...NOTICE, sessionId: undefined }, { ...NOTICE, text: 42 }, { sessionId: "caller", outcome: "sent" },
    ]) {
      expect(sayNoticesSchema.safeParse([raw]).success, JSON.stringify(raw)).toBe(false);
      expect(matches(SAY_NOTICE_SHAPE, raw), JSON.stringify(raw)).toBe(false);
    }
  });
});

describe("the poll answer's notices part", () => {
  const POLL = { run: "r", rev: 1, answers: [] };
  it("is optional, so an answer without notices is unchanged", () => {
    expect(parseSnapshot(JSON.stringify(POLL))?.notices).toBeUndefined();
  });
  it("carries the canonical list, of which the reader keeps the items it can vouch for", () => {
    const withNotices = { ...POLL, notices: [NOTICE, { ...NOTICE, outcome: "no-live-call" }] };
    expect(sayNoticesSchema.safeParse(withNotices.notices).success).toBe(true);
    expect(parseSnapshot(JSON.stringify(withNotices))?.notices).toEqual(withNotices.notices);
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
