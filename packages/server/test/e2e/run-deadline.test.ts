/**
 * The whole-run deadline: a run that stalls past it fails naming the stage it was in, instead of
 * holding the run lock for as long as the stall lasts.
 */
import { describe, expect, it } from "vitest";
import { bounded, RunStage } from "../../e2e/harness/run-deadline.js";

describe("bounded", () => {
  it("regression: rejects a never-settling step at the deadline, naming the stage it was in", async () => {
    const stage = new RunStage();
    stage.set("phone-link: proving the session after the run");
    await expect(bounded(100, "the run", stage, () => new Promise<never>(() => undefined))).rejects.toThrow(
      'the run passed its deadline of 100 ms in stage "phone-link: proving the session after the run"',
    );
  });

  it("names the stage as it is when the deadline fires, not when it was armed", async () => {
    const stage = new RunStage();
    const stalled = bounded(150, "the run", stage, () => new Promise<never>(() => undefined));
    stage.set("later stage");
    await expect(stalled).rejects.toThrow(/in stage "later stage"/);
  });

  it("returns the work's result when it finishes first", async () => {
    await expect(bounded(1_000, "the run", new RunStage(), () => Promise.resolve(7))).resolves.toBe(7);
  });

  it("passes the work's own failure through", async () => {
    await expect(bounded(1_000, "the run", new RunStage(), () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  });
});
