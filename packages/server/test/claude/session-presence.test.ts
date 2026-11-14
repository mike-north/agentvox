/**
 * Tests for the bound session's presence check: a session is reachable while its inbox socket
 * exists and the process named in the socket's file name (`<pid>.sock`) is running, and the watch
 * reports only changes, never after it is stopped.
 *
 * @see https://nodejs.org/api/process.html#processkillpid-signal (signal 0 tests for existence)
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type PresenceProbe,
  isSessionReachable,
  processAlive,
  watchSessionPresence,
} from "../../src/claude/session-presence.js";

/** A probe whose answers the test sets; records the pids it was asked about. */
function fakeProbe(state: { alive: boolean; socket: boolean }): PresenceProbe & { pids: number[] } {
  const pids: number[] = [];
  return {
    pids,
    processAlive: (pid) => {
      pids.push(pid);
      return state.alive;
    },
    socketExists: () => Promise.resolve(state.socket),
  };
}

describe("isSessionReachable", () => {
  it("is reachable while the socket exists and its owning process runs", async () => {
    const probe = fakeProbe({ alive: true, socket: true });
    expect(await isSessionReachable("/tmp/cc-socks/4242.sock", probe)).toBe(true);
    expect(probe.pids).toEqual([4242]);
  });

  it("is unreachable once the owning process has exited, even if its socket file lingers", async () => {
    expect(await isSessionReachable("/tmp/cc-socks/4242.sock", fakeProbe({ alive: false, socket: true }))).toBe(false);
  });

  it("is unreachable once the socket is gone", async () => {
    expect(await isSessionReachable("/tmp/cc-socks/4242.sock", fakeProbe({ alive: true, socket: false }))).toBe(false);
  });

  it.each(["0.sock", "-1.sock"])("treats %s as not present without probing a process", async (name) => {
    const probe = fakeProbe({ alive: true, socket: true });
    expect(await isSessionReachable(`/tmp/custom/${name}`, probe)).toBe(false);
    expect(probe.pids).toEqual([]);
  });

  it("uses socket existence alone for a name without a numeric suffix", async () => {
    const probe = fakeProbe({ alive: false, socket: true });
    expect(await isSessionReachable("/tmp/custom/inbox.sock", probe)).toBe(true);
    expect(probe.pids).toEqual([]);
    expect(await isSessionReachable("/tmp/custom/inbox.sock", fakeProbe({ alive: true, socket: false }))).toBe(false);
  });

  it("still checks a numeric suffix in a custom name", async () => {
    const probe = fakeProbe({ alive: true, socket: true });
    expect(await isSessionReachable("/tmp/custom/inbox4242.sock", probe)).toBe(true);
    expect(probe.pids).toEqual([4242]);
  });

  it("retains the socket-only result for a custom name ending in zero without probing PID 0", async () => {
    const probe = fakeProbe({ alive: true, socket: true });
    expect(await isSessionReachable("/tmp/custom/inbox0.sock", probe)).toBe(true);
    expect(probe.pids).toEqual([]);
  });

  it("checks the real file system and process table by default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentvox-presence-"));
    const live = join(dir, `${String(process.pid)}.sock`);
    writeFileSync(live, "");
    expect(await isSessionReachable(live)).toBe(true);
    expect(await isSessionReachable(join(dir, `${String(process.pid)}-missing.sock`))).toBe(false);
  });
});

describe("processAlive", () => {
  it.each([0, -1, 1.5, Number.POSITIVE_INFINITY])("refuses invalid pid %s", (pid) => {
    expect(processAlive(pid)).toBe(false);
  });
  it("is true for this process", () => {
    expect(processAlive(process.pid)).toBe(true);
  });

  it("is false for a pid no process can have", () => {
    // Above the largest pid macOS and Linux hand out.
    expect(processAlive(2 ** 30)).toBe(false);
  });
});

describe("watchSessionPresence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("says nothing while the session stays reachable", async () => {
    const changes: boolean[] = [];
    const stop = watchSessionPresence("/s/1.sock", (r) => changes.push(r), {
      probe: fakeProbe({ alive: true, socket: true }),
      intervalMs: 100,
    });
    await vi.advanceTimersByTimeAsync(500);
    stop();
    expect(changes).toEqual([]);
  });

  it("reports the session gone at the first check that finds it so, and back again when it returns", async () => {
    const state = { alive: true, socket: true };
    const changes: boolean[] = [];
    const stop = watchSessionPresence("/s/1.sock", (r) => changes.push(r), { probe: fakeProbe(state), intervalMs: 100 });
    await vi.advanceTimersByTimeAsync(150);
    state.alive = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(changes).toEqual([false]);
    await vi.advanceTimersByTimeAsync(300);
    expect(changes).toEqual([false]);
    state.alive = true;
    await vi.advanceTimersByTimeAsync(100);
    stop();
    expect(changes).toEqual([false, true]);
  });

  it("checks at once, so a bind to an already-dead session is corrected without waiting", async () => {
    const changes: boolean[] = [];
    const stop = watchSessionPresence("/s/1.sock", (r) => changes.push(r), {
      probe: fakeProbe({ alive: false, socket: false }),
      intervalMs: 10_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    stop();
    expect(changes).toEqual([false]);
  });

  it("reports nothing after it is stopped, even for a check already in flight", async () => {
    let finish: (exists: boolean) => void = () => undefined;
    const probe: PresenceProbe = {
      processAlive: () => true,
      socketExists: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    };
    const changes: boolean[] = [];
    const stop = watchSessionPresence("/s/1.sock", (r) => changes.push(r), { probe, intervalMs: 100 });
    stop();
    finish(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(changes).toEqual([]);
  });

  it("treats a probe that throws as unreachable", async () => {
    const probe: PresenceProbe = {
      processAlive: () => true,
      socketExists: () => Promise.reject(new Error("EIO")),
    };
    const changes: boolean[] = [];
    const stop = watchSessionPresence("/s/1.sock", (r) => changes.push(r), { probe, intervalMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    stop();
    expect(changes).toEqual([false]);
  });
});
