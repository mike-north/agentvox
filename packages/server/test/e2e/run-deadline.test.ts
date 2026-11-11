/**
 * The call loop's run deadline: a scenario that stalls past it is cut there, nothing of the run
 * starts afterwards, what was being started is waited for and torn down, hung commands are
 * killed, and only then is the run lock released.
 *
 * The regression: a run finished its scenario and then held the machine-wide run lock for 30
 * minutes. A first deadline released the lock but left the abandoned loop running, so the next
 * scenario started without the lock and its scratch session outlived the run.
 */
import { describe, expect, it } from "vitest";
import { RunAbandoned, RunDeadline, RunDeadlineExceeded, SCENARIO_DEADLINE_ENV, scenarioDeadlineMs, type RunDeadlineDeps } from "../../e2e/harness/run-deadline.js";

/** What a deadline's dependencies were asked to do, in order. */
function recorder(overrides: Partial<RunDeadlineDeps> = {}): { deps: RunDeadlineDeps; log: string[] } {
  const log: string[] = [];
  const deps: RunDeadlineDeps = {
    teardown: () => {
      log.push("teardown");
      return Promise.resolve();
    },
    killCommands: (final) => {
      log.push(final ? "kill and refuse" : "kill");
      return [];
    },
    release: () => {
      log.push("release");
    },
    settleMs: 1_000,
    teardownMs: 1_000,
    ...overrides,
  };
  return { deps, log };
}

const never = (): Promise<never> => new Promise<never>(() => undefined);

describe("RunDeadline.within", () => {
  it("regression: a stalled scenario stops the loop; the next scenario never starts, and the lock is released after teardown", async () => {
    const { deps, log } = recorder();
    const deadline = new RunDeadline(deps);
    const started: string[] = [];
    const scenarios = ["first", "second"];
    const loop = async (): Promise<void> => {
      for (const name of scenarios) {
        await deadline.within(100, `scenario ${name}`, async () => {
          deadline.enter(`${name}: setup`);
          started.push(name);
          await never();
        });
      }
    };
    await expect(loop()).rejects.toThrow(RunDeadlineExceeded);
    expect(started).toEqual(["first"]);
    expect(log).toEqual(["kill", "teardown", "kill and refuse", "release"]);
    await new Promise((r) => setTimeout(r, 150));
    expect(started).toEqual(["first"]);
  });

  it("names what passed its deadline and the stage it was in when it passed", async () => {
    const deadline = new RunDeadline(recorder().deps);
    const stalled = deadline.within(150, "scenario phone-link", async () => {
      deadline.enter("phone-link: setup");
      await new Promise((r) => setTimeout(r, 20));
      deadline.enter("phone-link: proving the session after the run");
      await never();
    });
    await expect(stalled).rejects.toThrow('scenario phone-link passed its deadline of 150 ms in stage "phone-link: proving the session after the run"');
  });

  it("regression: the abandoned work can enter no further stage and start nothing", async () => {
    const deadline = new RunDeadline(recorder().deps);
    let resume: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let after: unknown = null;
    const abandoned = deadline.within(50, "scenario first", async () => {
      await gate;
      try {
        deadline.enter("first: after the stall");
      } catch (err) {
        after = err;
      }
    });
    await expect(abandoned).rejects.toThrow(RunDeadlineExceeded);
    resume();
    await new Promise((r) => setTimeout(r, 10));
    expect(after).toBeInstanceOf(RunAbandoned);
    let ran = false;
    await expect(
      deadline.create("Chrome", () => {
        ran = true;
        return Promise.resolve();
      }),
    ).rejects.toThrow(RunAbandoned);
    expect(ran).toBe(false);
  });

  it("waits for what was being started before teardown, so teardown sees it", async () => {
    const log: string[] = [];
    const { deps } = recorder({
      teardown: () => {
        log.push("teardown");
        return Promise.resolve();
      },
    });
    const deadline = new RunDeadline(deps);
    const abandoned = deadline.within(50, "scenario first", async () => {
      await deadline.create("the scratch session", async () => {
        await new Promise((r) => setTimeout(r, 200));
        log.push("terminal recorded");
      });
      await never();
    });
    await expect(abandoned).rejects.toThrow(RunDeadlineExceeded);
    expect(log).toEqual(["terminal recorded", "teardown"]);
  });

  it("aborts the scenario's own waits through onAbandon", async () => {
    const deadline = new RunDeadline(recorder().deps);
    const controller = new AbortController();
    deadline.onAbandon(() => {
      controller.abort(new RunAbandoned("cut"));
    });
    await expect(deadline.within(50, "scenario first", never)).rejects.toThrow(RunDeadlineExceeded);
    expect(controller.signal.aborted).toBe(true);
  });

  it("regression: releases the lock even when teardown never finishes, and says so", async () => {
    const { deps, log } = recorder({ teardown: never, teardownMs: 100 });
    const deadline = new RunDeadline(deps);
    await expect(deadline.within(50, "scenario first", never)).rejects.toThrow(/teardown had not finished after 100 ms/);
    expect(log.at(-1)).toBe("release");
  });

  it("kills the commands still running, and names their pids", async () => {
    const { deps } = recorder({ killCommands: (final) => (final ? [] : ["pid 4242 (hc read)"]) });
    const deadline = new RunDeadline(deps);
    await expect(deadline.within(50, "scenario first", never)).rejects.toThrow(/killed the commands still running: pid 4242 \(hc read\)/);
  });

  it("returns the work's result, and passes its own failure through, without releasing the lock", async () => {
    const { deps, log } = recorder();
    const deadline = new RunDeadline(deps);
    await expect(deadline.within(1_000, "scenario first", () => Promise.resolve(7))).resolves.toBe(7);
    await expect(deadline.within(1_000, "scenario first", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(log).toEqual([]);
    expect(() => {
      deadline.enter("next: setup");
    }).not.toThrow();
  });
});

describe("scenarioDeadlineMs", () => {
  it("is the default when the variable is unset or empty", () => {
    expect(scenarioDeadlineMs({}, 600_000)).toBe(600_000);
    expect(scenarioDeadlineMs({ [SCENARIO_DEADLINE_ENV]: "" }, 600_000)).toBe(600_000);
  });

  it("takes a positive whole number of ms", () => {
    expect(scenarioDeadlineMs({ [SCENARIO_DEADLINE_ENV]: "25000" }, 600_000)).toBe(25_000);
  });

  it.each(["0", "-5", "1.5", "ten", "1e400"])("refuses %s", (raw) => {
    expect(() => scenarioDeadlineMs({ [SCENARIO_DEADLINE_ENV]: raw }, 600_000)).toThrow(/must be a positive whole number/);
  });
});
