/**
 * The loop's `exec` helper gives up on a hung child.
 *
 * The regression: `exec("hc", ["read", …])` had no timeout, so a child that never exited left
 * the awaiting step, and the run's lock, held forever. A hung child is killed and the failure
 * names the command.
 */
import { describe, expect, it, vi } from "vitest";
import { exec, isRunning, killRunningCommands } from "../../e2e/harness/system.js";

describe("isRunning", () => {
  it.each([0, -1, 1.5, "not-a-pid"])("does not probe invalid pid %s", (pid) => {
    const kill = vi.spyOn(process, "kill");
    try {
      expect(isRunning(pid as number)).toBe(false);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
});

describe("exec", () => {
  it("regression: kills a child that outlives its timeout and names it", async () => {
    const started = Date.now();
    await expect(exec(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { timeoutMs: 300 })).rejects.toThrow(/timed out after 300 ms and was killed/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("returns stdout of a command that finishes in time", async () => {
    await expect(exec(process.execPath, ["-e", "process.stdout.write('ok')"])).resolves.toBe("ok");
  });

  it("still rejects with the command's own failure when it exits non-zero", async () => {
    await expect(exec(process.execPath, ["-e", "process.exit(3)"])).rejects.not.toThrow(/timed out/);
  });
});

describe("killRunningCommands", () => {
  // Bug: a hung child alive when the run's deadline passed was not recorded anywhere, and its
  // exec timer died with the process, so it outlived the run.
  it("regression: kills a command still running by pid, and its exec says the run was abandoned", async () => {
    const hung = exec(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"]);
    const settled = hung.then(
      () => "resolved",
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    await new Promise((r) => setTimeout(r, 200));
    const killed = killRunningCommands();
    expect(killed).toHaveLength(1);
    expect(killed[0]).toMatch(/^pid \d+ \(.*node -e setTimeout/);
    expect(await settled).toMatch(/was killed: the run was abandoned/);
    const pid = Number(/^pid (\d+)/.exec(killed[0] ?? "")?.[1]);
    expect(isRunning(pid)).toBe(false);
    expect(killRunningCommands()).toEqual([]);
  });

  // Bug: the abandoned run's retry loop started a new `hc read` while teardown ran; one started
  // after the last kill would have outlived the process.
  it("regression: after the final kill, starts no further command", async () => {
    killRunningCommands({ refuseNew: true });
    await expect(exec(process.execPath, ["-e", "1"])).rejects.toThrow(/was not started: the run was abandoned/);
  });
});
