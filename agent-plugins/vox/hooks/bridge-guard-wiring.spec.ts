/**
 * Proves this package's vitest config arms the bridge guard (`scripts/bridge-guard`): a test that
 * reaches the Agent Vox bridge's default port 7331 must fail, not talk to whatever is listening
 * there. The guard's behaviour is tested once, in `scripts/bridge-guard.test.ts`; this file only
 * fails if the package's `setupFiles` entry is removed. The violation provoked here is consumed so
 * this test itself passes. Nothing leaves the process.
 */
import { describe, expect, it } from "vitest";

/** The handle the guard's setup file publishes on `globalThis`. */
interface GuardHandle {
  drain(): string[];
}

function guard(): GuardHandle | undefined {
  return (globalThis as Record<symbol, unknown>)[Symbol.for("agentvox.bridgeGuard")] as GuardHandle | undefined;
}

describe("the bridge guard in this package's test setup", () => {
  it("is armed", () => {
    expect(guard()).toBeDefined();
  });

  it("refuses a fetch to the default bridge port and records it", async () => {
    await expect(fetch("http://127.0.0.1:7331/api/health")).rejects.toThrow(/default port 7331/);
    expect(guard()?.drain()).toHaveLength(1);
  });
});
