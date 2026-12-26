/**
 * One call's savings follow the published 60-second timeout and $0.03/minute difference.
 * @see https://developers.openai.com/api/docs/guides/live-conversations#managing-idle-sessions
 * @see https://developers.openai.com/api/docs/pricing#gpt-live
 */
import { describe, expect, it } from "vitest";
import { StandbySavings } from "../../src/core/standby-savings.js";

describe("standby savings", () => {
  it("counts measured pause intervals once and includes a pause still open at hangup", () => {
    const savings = new StandbySavings(true, 0);
    savings.transition(true, 60_000);
    savings.transition(true, 75_000);
    savings.transition(false, 90_000);
    savings.transition(false, 95_000);
    savings.transition(true, 150_000);
    expect(savings.at(180_000)).toEqual({ mode: "measured", milliseconds: 60_000, usd: 0.03 });
  });

  it("subtracts the timeout from each quiet stretch and excludes waiting for a spoken request", () => {
    const savings = new StandbySavings(false, 0);
    savings.speech(90_000);
    savings.speech(95_000);
    savings.requestPending(true, 110_000);
    savings.requestPending(false, 400_000);
    expect(savings.at(450_000)).toEqual({ mode: "estimated", milliseconds: 30_000, usd: 0.015 });
    expect(savings.at(490_000)).toEqual({ mode: "estimated", milliseconds: 60_000, usd: 0.03 });
  });
});
