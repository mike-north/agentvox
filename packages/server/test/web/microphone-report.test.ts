/**
 * The page's reports of a lost microphone (`web/microphone-report.ts`). The decision they follow:
 * a `lost` microphone is reported once per loss, `kept-previous` never (that call still hears the
 * user), a recovery re-arms the next loss, and mute plays no part.
 */
import { describe, expect, it } from "vitest";
import { MAX_REPORT_RETRIES, MicrophoneLossReport, REPORT_RETRY_MS, type ReportOutcome } from "../../src/web/microphone-report.js";

interface Harness {
  readonly report: MicrophoneLossReport;
  /** Each `lost` value sent, in order. */
  readonly sent: boolean[];
  /** Timers armed, in order. */
  readonly timers: { fn: () => void; ms: number; cancelled: boolean }[];
  /** What the next sends resolve with; `ok` once these run out. */
  readonly outcomes: ReportOutcome[];
}

function harness(): Harness {
  const sent: boolean[] = [];
  const timers: Harness["timers"] = [];
  const outcomes: ReportOutcome[] = [];
  const report = new MicrophoneLossReport({
    send: (lost) => {
      sent.push(lost);
      return Promise.resolve(outcomes.shift() ?? { ok: true });
    },
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  return { report, sent, timers, outcomes };
}

/** Lets the sends' promises settle. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("MicrophoneLossReport", () => {
  it("reports a lost microphone exactly once, however often the follower repeats it", () => {
    const h = harness();
    h.report.observe("lost");
    h.report.observe("lost");
    h.report.observe("lost");
    expect(h.sent).toEqual([true]);
  });

  it("never reports kept-previous, whose call still hears the user", () => {
    const h = harness();
    h.report.observe("kept-previous");
    h.report.observe(null);
    h.report.observe("kept-previous");
    expect(h.sent).toEqual([]);
  });

  it("reports a recovery, and then a second loss", () => {
    const h = harness();
    h.report.observe("lost");
    h.report.observe(null);
    h.report.observe("lost");
    expect(h.sent).toEqual([true, false, true]);
  });

  it("sends nothing for an ordinary call", () => {
    const h = harness();
    h.report.observe(null);
    expect(h.sent).toEqual([]);
  });

  it("sends nothing once the call is over", () => {
    const h = harness();
    h.report.stop();
    h.report.observe("lost");
    expect(h.sent).toEqual([]);
  });

  it("states a report again when the transport could not carry it, up to a bound", async () => {
    const h = harness();
    h.outcomes.push(...Array.from({ length: MAX_REPORT_RETRIES + 1 }, () => ({ ok: false, reason: "failed" }) as const));
    h.report.observe("lost");
    for (let i = 0; i < MAX_REPORT_RETRIES; i++) {
      await settle();
      const timer = h.timers.at(-1);
      expect(timer?.ms).toBe(REPORT_RETRY_MS);
      timer?.fn();
    }
    await settle();
    expect(h.sent).toEqual(Array.from({ length: MAX_REPORT_RETRIES + 1 }, () => true));
    expect(h.timers).toHaveLength(MAX_REPORT_RETRIES);
  });

  it("does not retry a report the bridge refused", async () => {
    const h = harness();
    h.outcomes.push({ ok: false, reason: "not-allowed-now" });
    h.report.observe("lost");
    await settle();
    expect(h.timers).toEqual([]);
  });

  it("drops a pending retry once the microphone is back or the call is over", async () => {
    const h = harness();
    h.outcomes.push({ ok: false, reason: "failed" });
    h.report.observe("lost");
    await settle();
    h.report.observe(null);
    expect(h.timers[0]?.cancelled).toBe(true);
    expect(h.sent).toEqual([true, false]);

    const ended = harness();
    ended.outcomes.push({ ok: false, reason: "failed" });
    ended.report.observe("lost");
    await settle();
    ended.report.stop();
    expect(ended.timers[0]?.cancelled).toBe(true);
  });
});
