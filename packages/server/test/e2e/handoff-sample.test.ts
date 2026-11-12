/** Sampling and joining use only synthetic transcripts and never depend on a live call. */
import { describe, expect, it } from "vitest";
import { collect, selectSample } from "../../e2e/replay/handoff-sample.js";

describe("handoff sampling", () => {
  it("keeps every record when fewer than the limit exist", () => {
    const rows = Array.from({ length: 5 }, (_, n) => ({ id: String(n), day: "one", length: n }));
    expect(selectSample(rows, 40)).toHaveLength(5);
  });
  it("stratifies by day and length reproducibly, independent of input order", () => {
    const rows = ["one", "two", "three"].flatMap((day) => Array.from({ length: 100 }, (_, length) => ({ id: `${day}-${String(length)}`, day, length })));
    const chosen = selectSample(rows, 40);
    expect(chosen).toHaveLength(40);
    for (const day of ["one", "two", "three"]) {
      const lengths = chosen.filter((row) => row.day === day).map((row) => row.length);
      expect(lengths).toContain(0);
      expect(lengths).toContain(99);
    }
    expect(selectSample([...rows].reverse(), 40)).toEqual(chosen);
  });
  it("joins only an envelope with a matching handed-over request", () => {
    const transcripts = [{ type: "user", message: { content: "[agentvox · request id1] synthetic" } }, { type: "user", message: { content: "unrelated" } }];
    const events = [{ request: "id1", kind: "request.handed-over", ts: "2026-11-10T12:00:00Z", data: {} }, { request: "id2", kind: "request.handed-over", ts: "2026-11-10T12:00:01Z" }];
    expect(collect(transcripts, events)).toMatchObject([{ id: "id1", day: "2026-11-10", envelope: "[agentvox · request id1] synthetic" }]);
  });
});
