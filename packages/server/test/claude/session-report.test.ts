/** Session reports must identify a live, user-owned inbox and retire superseded conversations. */
import { createServer, type Server } from "node:net";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionReports, validateSessionSocket } from "../../src/claude/session-report.js";

let dir: string;
let server: Server;
const pid = process.pid;
let sequence = 0;
const report = (sessionId: string, socketPath: string) => ({ sessionId, socketPath, token: "fixture-token", cwd: "/tmp", instance: "module-one", sequence: ++sequence });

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
  it("forgets a dead socket's retired identity and permits a fresh report", async () => {
    let reachable = true;
    const reports = new SessionReports(() => reachable ? Promise.resolve(pid) : Promise.reject(new Error("gone")));
    const first = report("old", "/old");
    await reports.put(first);
    await reports.put(report("new", "/old"));
    expect(reports.isRetired("old")).toBe(true);
    reachable = false;
    await reports.prune();
    expect(reports.isRetired("old")).toBe(false);
    expect(reports.get("new")).toBeNull();
    reachable = true;
    await expect(reports.put(report("old", "/new"))).resolves.toEqual([]);
  });

  it("does not replace a valid report when validation fails", async () => {
    const reports = new SessionReports((path) => path.endsWith("bad") ? Promise.reject(new Error("invalid")) : Promise.resolve(pid));
    await reports.put(report("session-one", "/good"));
    await expect(reports.put(report("session-two", "/bad"))).rejects.toThrow();
    expect(reports.get("session-one")?.socketPath).toBe("/good");
  });
});
