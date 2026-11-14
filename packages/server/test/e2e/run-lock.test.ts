/**
 * The call loop's run lock: one run at a time, a second run waiting for it or refusing with the
 * holder named, a killed run's lock taken over, and a run never removing another's lock. Real
 * files in a scratch directory and real processes as holders.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { acquireRunLock, acquireRunLockTakingOver, defaultRunLockPath, describeHolder, type RunLockHolder } from "../../e2e/harness/run-lock.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

const lockPath = (): string => {
  return join(scratchDir("agentvox-e2e-lock-"), "call.lock");
};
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

  it("abandons a lock wait when its caller is interrupted without releasing the holder", async () => {
    const path = lockPath();
    const first = await acquireRunLock(request(path));
    const abort = new AbortController();
    try {
      await expect(acquireRunLock({
        ...request(path, 5_000),
        signal: abort.signal,
        onWait: () => { abort.abort(); },
      })).rejects.toMatchObject({ name: "AbortError" });
      expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ token: first.holder.token });
    } finally {
      first.release();
    }
  });

  it("does not take a free lock after its caller is already interrupted", async () => {
    const path = lockPath();
    const abort = new AbortController();
    abort.abort();
    await expect(acquireRunLock({ ...request(path), signal: abort.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(existsSync(path)).toBe(false);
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

  it.each([0, -1, 1.5, "not-a-pid"])("takes over a lock with an invalid holder pid %s", async (pid) => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify({ pid, token: "other", checkout: "/other", scenarios: [] }));
    const kill = vi.spyOn(process, "kill");
    try {
      const { lock } = await acquireRunLockTakingOver(request(path));
      expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ pid: process.pid, token: lock.holder.token });
      lock.release();
      expect(kill).not.toHaveBeenCalledWith(pid, 0);
      expect(existsSync(path)).toBe(false);
    } finally {
      kill.mockRestore();
    }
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

  it("tells the run that took over a killed run's lock whose it was, its runs directory included", async () => {
    const path = lockPath();
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const pid = child.pid ?? 0;
    await new Promise((r) => child.once("exit", r));
    writeHolder(path, { pid, runsDir: "/tmp/agentvox-e2e-run-dead" });
    const { lock, tookOverFrom } = await acquireRunLockTakingOver({ ...request(path), runsDir: "/tmp/agentvox-e2e-run-mine" });
    expect(tookOverFrom).toEqual([expect.objectContaining({ pid, token: "other", runsDir: "/tmp/agentvox-e2e-run-dead" }) as unknown]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ runsDir: "/tmp/agentvox-e2e-run-mine" });
    lock.release();
  });

  it("tells a run that found the lock free that it took over nothing", async () => {
    const { lock, tookOverFrom } = await acquireRunLockTakingOver(request(lockPath()));
    expect(tookOverFrom).toEqual([]);
    lock.release();
  });

  // The lock is written whole and then linked into place, so it is never seen empty: a run taking
  // over a stale lock could otherwise take a lock being written for an unreadable one and remove it.
  it("leaves no draft beside the lock, whether it took the lock or found it held", async () => {
    const path = lockPath();
    const lock = await acquireRunLock(request(path));
    await expect(acquireRunLock(request(path))).rejects.toThrow(/holds the call loop's run lock/);
    expect(readdirSync(dirname(path))).toEqual(["call.lock"]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ token: lock.holder.token });
    lock.release();
    expect(readdirSync(dirname(path))).toEqual([]);
  });

  it("describes an unreadable holder without inventing one", () => {
    expect(describeHolder(null)).toBe("another call loop run");
  });
});

describe("where the run lock lives", () => {
  const saved = process.env["TMPDIR"];
  afterEach(() => {
    if (saved === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = saved;
  });

  // Bug: the lock was under os.tmpdir(), which follows TMPDIR, so two shells of one user with
  // different TMPDIRs (an agent's sandboxed shell beside an hc terminal) took different locks.
  it("is the same path whatever TMPDIR says, so every shell of the user finds one lock", () => {
    const a = scratchDir("agentvox-e2e-tmpa-");
    const b = scratchDir("agentvox-e2e-tmpb-");
    process.env["TMPDIR"] = a;
    expect(tmpdir()).toBe(a);
    const underA = defaultRunLockPath();
    process.env["TMPDIR"] = b;
    expect(tmpdir()).toBe(b);
    expect(defaultRunLockPath()).toBe(underA);
    expect(underA.startsWith(a) || underA.startsWith(b)).toBe(false);
  });

  it("is per user", () => {
    expect(defaultRunLockPath()).toBe(`/tmp/agentvox-e2e-call-${String(userInfo().uid)}.lock`);
    expect(defaultRunLockPath(501)).not.toBe(defaultRunLockPath(502));
  });
});
