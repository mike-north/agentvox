/** Session reports must identify a live, user-owned inbox and retire superseded conversations. */
import { createServer, type Server } from "node:net";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_IDLE_SOCKETS, SessionReports, validateSessionSocket } from "../../src/claude/session-report.js";

let dir: string;
let server: Server;
const pid = process.pid;
let sequence = 0;
const report = (sessionId: string, socketPath: string) => ({ sessionId, socketPath, token: "fixture-token", cwd: "/tmp", sequence: ++sequence });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vox-inbox-"));
  server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(join(dir, `${String(pid)}.sock`), resolve));
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  await rm(dir, { recursive: true, force: true });
});

describe("reported inbox validation", () => {
  it("accepts a live socket held by its named process", async () => {
    if (process.platform !== "darwin") return;
    await expect(validateSessionSocket(join(dir, `${String(pid)}.sock`), { socketDir: dir })).resolves.toBe(pid);
  });
  it("uses the bridge-owned command runner for the ownership check", async () => {
    if (process.platform !== "darwin") return;
    const calls: string[][] = [];
    const path = join(dir, `${String(pid)}.sock`);
    const runCommand = (file: string, args: readonly string[]) => {
      calls.push([file, ...args]);
      return Promise.resolve(`p${String(pid)}\nu${String(process.getuid?.())}\nn${path}\n`);
    };
    await expect(validateSessionSocket(path, { socketDir: dir, runCommand })).resolves.toBe(pid);
    expect(calls).toEqual([["/usr/sbin/lsof", "-U", "-a", "-p", String(pid), "-Fpun"]]);
  });
  it("rejects paths outside the socket folder and traversal", async () => {
    await expect(validateSessionSocket(join(dir, "..", "escape.sock"), { socketDir: dir })).rejects.toThrow();
    await expect(validateSessionSocket(`${dir}/../${(dir.split("/").at(-1) ?? "")}/${String(pid)}.sock`, { socketDir: dir })).rejects.toThrow();
  });
  it("rejects a symlink even when its target is a socket", async () => {
    const other = join(dir, "123.sock");
    await symlink(join(dir, `${String(pid)}.sock`), other);
    await expect(validateSessionSocket(other, { socketDir: dir })).rejects.toThrow();
  });
  it("rejects a named pid that is not the holder", async () => {
    const other = createServer();
    const path = join(dir, "1.sock");
    await new Promise<void>((resolve, reject) => other.once("error", reject).listen(path, resolve));
    try { await expect(validateSessionSocket(path, { socketDir: dir })).rejects.toThrow(); }
    finally { await new Promise<void>((resolve) => other.close(() => { resolve(); })); }
  });
  it("rejects a real socket named for a dead pid and malformed pid names", async () => {
    const other = createServer();
    const path = join(dir, "99999999.sock");
    await new Promise<void>((resolve, reject) => other.once("error", reject).listen(path, resolve));
    try {
      await expect(validateSessionSocket(path, { socketDir: dir })).rejects.toThrow();
      await expect(validateSessionSocket(join(dir, `${String(pid)}x.sock`), { socketDir: dir })).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => { other.close(() => { resolve(); }); });
    }
  });
});

describe("session report lifecycle", () => {
  it("replaces a resumed socket and retires the old id after clear", async () => {
    const reports = new SessionReports(() => Promise.resolve(pid));
    await reports.put(report("session-one", "/tmp/cc-socks/42.sock"));
    await reports.put(report("session-one", "/tmp/cc-socks/43.sock"));
    expect(reports.get("session-one")?.socketPath).toBe("/tmp/cc-socks/43.sock");
    await reports.put(report("session-two", "/tmp/cc-socks/43.sock"));
    expect(reports.get("session-one")).toBeNull();
    expect(reports.get("session-two")?.socketPath).toBe("/tmp/cc-socks/43.sock");
    await expect(reports.put({ ...report("session-one", "/tmp/cc-socks/43.sock"), sequence: 0 })).rejects.toThrow();
    expect(reports.get("session-two")).not.toBeNull();
  });
  it("rejects a stale report after a validation failure but accepts a newer one", async () => {
    let failing = false;
    const reports = new SessionReports(() => failing ? Promise.reject(new Error("temporary failure")) : Promise.resolve(pid));
    const socketPath = "/ordered";
    await reports.put({ ...report("old", socketPath), sequence: 10 });
    expect(await reports.end({ sessionId: "old", socketPath, sequence: 12 })).toBe(true);
    failing = true;
    await expect(reports.put({ ...report("new", socketPath), sequence: 13 })).rejects.toThrow();
    expect(reports.isRetired("old")).toBe(true);
    failing = false;
    await expect(reports.put({ ...report("old", socketPath), sequence: 11 })).rejects.toThrow();
    expect(reports.get("old")).toBeNull();
    await expect(reports.put({ ...report("new", socketPath), sequence: 14 })).resolves.toEqual([]);
    expect(reports.get("new")?.socketPath).toBe(socketPath);
  });

  it("does not let a stale failed sweep drop a newer validated report", async () => {
    let calls = 0;
    let failSweep: () => void = () => { throw new Error("sweep did not start"); };
    const blocked = new Promise<number>((_resolve, reject) => { failSweep = () => { reject(new Error("old check failed")); }; });
    const reports = new SessionReports(() => { calls += 1; return calls === 2 ? blocked : Promise.resolve(pid); });
    const socketPath = "/racing";
    await reports.put({ ...report("old", socketPath), sequence: 1 });
    const sweep = reports.prune();
    await reports.put({ ...report("new", socketPath), sequence: 2 });
    failSweep();
    await sweep;
    expect(reports.get("new")?.socketPath).toBe(socketPath);
  });

  it("drops vanished socket credentials without discarding its ordering", async () => {
    let reachable = true;
    const reports = new SessionReports(() => reachable ? Promise.resolve(pid) : Promise.reject(new Error("socket gone")));
    const socketPath = "/gone";
    await reports.put({ ...report("current", socketPath), sequence: 10 });
    reachable = false;
    await reports.prune();
    expect(reports.get("current")).toBeNull();
    reachable = true;
    await expect(reports.put({ ...report("stale", socketPath), sequence: 9 })).rejects.toThrow();
    await expect(reports.put({ ...report("fresh", socketPath), sequence: 11 })).resolves.toEqual([]);
  });

  it("keeps a dead socket's retired identity until a fresh report", async () => {
    let reachable = true;
    const reports = new SessionReports(() => reachable ? Promise.resolve(pid) : Promise.reject(new Error("gone")));
    const first = report("old", "/old");
    await reports.put(first);
    await reports.put(report("new", "/old"));
    expect(reports.isRetired("old")).toBe(true);
    reachable = false;
    await reports.prune();
    expect(reports.isRetired("old")).toBe(true);
    expect(reports.get("new")).toBeNull();
    reachable = true;
    await expect(reports.put(report("old", "/new"))).resolves.toEqual([]);
    expect(reports.isRetired("old")).toBe(false);
  });

  it("bug: ended sessions are not rechecked on every sweep", async () => {
    const checked: string[] = [];
    const reports = new SessionReports((path) => { checked.push(path); return Promise.resolve(pid); });
    await reports.put(report("ended", "/ended"));
    await reports.put(report("current", "/current"));
    await reports.end({ sessionId: "ended", socketPath: "/ended", sequence: ++sequence });
    checked.length = 0;
    await reports.prune();
    expect(checked).toEqual(["/current"]);
  });

  it("bug: ended sessions are forgotten oldest first past the bound, never a current one", async () => {
    const reports = new SessionReports(() => Promise.resolve(pid));
    await reports.put(report("current", "/current"));
    const ids = Array.from({ length: MAX_IDLE_SOCKETS + 1 }, (_, i) => String(i));
    for (const id of ids) await reports.put(report(id, `/${id}`));
    // They end in the reverse of the order they started, so the last one started ended longest ago.
    for (const id of [...ids].reverse()) await reports.end({ sessionId: id, socketPath: `/${id}`, sequence: ++sequence });
    await reports.prune();
    expect(reports.isRetired(String(MAX_IDLE_SOCKETS))).toBe(false);
    expect(reports.isRetired(String(MAX_IDLE_SOCKETS - 1))).toBe(true);
    expect(reports.isRetired("0")).toBe(true);
    expect(reports.get("current")?.socketPath).toBe("/current");
  });

  it("does not replace a valid report when validation fails", async () => {
    const reports = new SessionReports((path) => path.endsWith("bad") ? Promise.reject(new Error("invalid")) : Promise.resolve(pid));
    await reports.put(report("session-one", "/good"));
    await expect(reports.put(report("session-two", "/bad"))).rejects.toThrow();
    expect(reports.get("session-one")?.socketPath).toBe("/good");
  });
});
