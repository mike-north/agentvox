/**
 * The per-port restart lock `ready` holds while it re-checks, stops and replaces an older bridge
 * (`ready-startup.ts`): two callers never run that work at once, and a lock a dead caller left
 * behind does not block forever.
 *
 * @see ../../../docs/superpowers/specs/2026-12-09-ready-call.md
 */
import { mkdirSync, mkdtempSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeSocketPath } from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import { withRestartLock } from "../src/ready-startup.js";

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "vox-lock-"));
  mkdirSync(join(dir, ".agentvox", "run"), { recursive: true, mode: 0o700 });
  return dir;
}

describe("withRestartLock", () => {
  it("runs one restart at a time on the same port", async () => {
    const dir = home();
    const order: string[] = [];
    let release!: () => void;
    const first = withRestartLock(47123, async () => {
      order.push("first in");
      await new Promise<void>((resolve) => { release = resolve; });
      order.push("first out");
    }, dir);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = withRestartLock(47123, () => { order.push("second"); return Promise.resolve(); }, dir);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(order).toEqual(["first in"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first in", "first out", "second"]);
  });

  it("releases the lock when the work fails", async () => {
    const dir = home();
    await expect(withRestartLock(47124, () => Promise.reject(new Error("boom")), dir)).rejects.toThrow("boom");
    expect(await withRestartLock(47124, () => Promise.resolve("again"), dir)).toBe("again");
  });

  it("breaks a lock left behind by a caller that died mid-restart", async () => {
    const dir = home();
    const lock = `${bridgeSocketPath(dir, 47125)}.restart`;
    mkdirSync(lock);
    const old = new Date(Date.UTC(2026, 0, 1));
    utimesSync(lock, old, old);
    expect(await withRestartLock(47125, () => Promise.resolve("ran"), dir)).toBe("ran");
  });
});
