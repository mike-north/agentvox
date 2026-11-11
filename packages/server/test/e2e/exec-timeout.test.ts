/**
 * The loop's `exec` helper gives up on a hung child.
 *
 * The regression: `exec("hc", ["read", …])` had no timeout, so a child that never exited left
 * the awaiting step, and the run's lock, held forever. A hung child is killed and the failure
 * names the command.
 */
import { describe, expect, it } from "vitest";
import { exec } from "../../e2e/harness/system.js";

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
