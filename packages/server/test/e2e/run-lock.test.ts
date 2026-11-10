/**
 * The call loop's run lock: one run at a time, a second run waiting for it or refusing with the
 * holder named, a killed run's lock taken over, and a run never removing another's lock. Real
 * files in a scratch directory and real processes as holders.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireRunLock, describeHolder, type RunLockHolder } from "../../e2e/harness/run-lock.js";

const lockPath = (): string => join(mkdtempSync(join(tmpdir(), "agentvox-e2e-lock-")), "call.lock");
const request = (path: string, waitMs = 0) => ({ path, checkout: "/checkout", scenarios: ["what-branch-mcp"], waitMs, pollMs: 50 });

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

/** A running process to stand for another run holding the lock. */
function otherRun(): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  children.push(child);
  if (child.pid === undefined) throw new Error("could not start a stand-in process");
  return child.pid;
}

function writeHolder(path: string, holder: Partial<RunLockHolder>): void {
  writeFileSync(path, JSON.stringify({ token: "other", startedAt: "2026-11-10T18:00:00.000Z", checkout: "/other", scenarios: ["stale-reply"], ...holder }));
}

describe("the run lock", () => {
  it("is taken when free, holds this run, and is released", async () => {
    const path = lockPath();
    const lock = await acquireRunLock(request(path));
    const written = JSON.parse(readFileSync(path, "utf8")) as RunLockHolder;
    expect(written).toMatchObject({ pid: process.pid, checkout: "/checkout", scenarios: ["what-branch-mcp"] });
    lock.release();
    expect(existsSync(path)).toBe(false);
  });

  // Bug: two loop runs at once each saw the other's project entries come and go in ~/.claude.json
  // and failed the check that the run changed no other entry.
  it("refuses a second run while another holds it, naming the holder", async () => {
    const path = lockPath();
    const pid = otherRun();
    writeHolder(path, { pid });
    const waited: (RunLockHolder | null)[] = [];
    await expect(acquireRunLock({ ...request(path, 200), onWait: (h) => waited.push(h) })).rejects.toThrow(
      new RegExp(`pid ${String(pid)} \\(stale-reply, from /other.*did not finish within 0 s`),
    );
    expect(waited.map((h) => h?.pid)).toEqual([pid]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ pid, token: "other" });
  });

  it("makes a second run wait until the first releases it", async () => {
    const path = lockPath();
    const first = await acquireRunLock(request(path));
    let waitedFor: RunLockHolder | null = null;
    const second = acquireRunLock({
      ...request(path, 5_000),
      onWait: (h) => {
        waitedFor = h;
      },
    });
    setTimeout(() => {
      first.release();
    }, 300);
    const lock = await second;
    expect(waitedFor).toMatchObject({ token: first.holder.token });
    expect(lock.holder.token).not.toBe(first.holder.token);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ token: lock.holder.token });
    lock.release();
  });

  it("takes over the lock of a run that was killed", async () => {
    const path = lockPath();
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const pid = child.pid ?? 0;
    await new Promise((r) => child.once("exit", r));
    writeHolder(path, { pid });
    const lock = await acquireRunLock(request(path));
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ pid: process.pid, token: lock.holder.token });
    lock.release();
  });

  it("takes over a lock file left unreadable, once it is no longer being written", async () => {
    const path = lockPath();
    writeFileSync(path, "{");
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    const lock = await acquireRunLock(request(path));
    expect(lock.holder.pid).toBe(process.pid);
    lock.release();
  });

  it("never removes another run's lock on release", async () => {
    const path = lockPath();
    const lock = await acquireRunLock(request(path));
    const pid = otherRun();
    writeHolder(path, { pid });
    lock.release();
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ pid, token: "other" });
  });

  it("describes an unreadable holder without inventing one", () => {
    expect(describeHolder(null)).toBe("another call loop run");
  });
});
