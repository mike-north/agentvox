/** Private reports let the bridge follow a resumed session and retire the cleared session. */
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { AgentVoxServer } from "../../src/server.js";
import { privateHome } from "../support/private-home.js";
import { postSocketJson, requireSocket } from "./helpers.js";

const surface = { host: "claude-code", role: "control", id: "band" };
let sequence = 0;
const report = (sessionId: string, socketPath: string) => ({ sessionId, socketPath, cwd: "/tmp", token: "fake-token", sequence: ++sequence });

describe("session report lifecycle on the bridge", () => {
  it("retires an initial binding even when clear is its first report", async () => {
    const server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
      publicDir: mkdtempSync(join(tmpdir(), "vox-report-public-")), home: privateHome(),
      validateSessionSocket: () => Promise.resolve(123),
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    await server.listen();
    const socket = requireSocket(server.socketPath);
    server.bindSession({ sessionId: "old", cwd: "/tmp", label: "tmp", socketPath: "/tmp/cc-socks/123.sock", token: "fake-token", interrupt: { kind: "none" } });
    try {
      expect((await postSocketJson(socket, "/api/session-report", report("new", "/tmp/cc-socks/123.sock"))).status).toBe(200);
      expect(server.boundSession?.sessionId).toBe("new");
      expect(server.stateStore.state.session?.id).toBe("new");
      expect((await postSocketJson(socket, "/api/session-report", { ...report("old", "/tmp/cc-socks/123.sock"), sequence: 0 })).status).toBe(400);
    } finally { await server.close(); }
  });

  it("follows resume and refuses to bind the old id after clear", async () => {
    const server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
      publicDir: mkdtempSync(join(tmpdir(), "vox-report-public-")), home: privateHome(),
      validateSessionSocket: () => Promise.resolve(123),
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    await server.listen();
    const socket = requireSocket(server.socketPath);
    const sendReport = (id: string, path: string) => postSocketJson(socket, "/api/session-report", report(id, path));
    const bind = (id: string, commandId: string) => postSocketJson(socket, "/api/surface/commands", {
      surface, command: { type: "command", id: commandId, name: "session.bind", args: { sessionId: id } },
    });
    try {
      expect((await sendReport("old", "/tmp/cc-socks/123.sock")).status).toBe(200);
      expect((await bind("old", "one")).body).toMatchObject({ type: "ack" });
      expect((await sendReport("old", "/tmp/cc-socks/456.sock")).status).toBe(200);
      await vi.waitFor(() => { expect(server.boundSession?.socketPath).toBe("/tmp/cc-socks/456.sock"); });
      expect((await sendReport("new", "/tmp/cc-socks/456.sock")).status).toBe(200);
      expect(server.boundSession?.sessionId).toBe("new");
      expect(server.stateStore.state.session?.id).toBe("new");
      expect((await postSocketJson(socket, "/api/requests/claim", { sessionId: "old" })).body).toEqual({ request: null });
      expect((await bind("old", "two")).body).toMatchObject({ type: "rejected" });
      expect((await bind("new", "three")).body).toMatchObject({ type: "ack" });
    } finally { await server.close(); }
  });
});

describe("a retired conversation can become current again", () => {
  it.each([
    ["the same socket", "/tmp/cc-socks/123.sock"],
    ["a new socket", "/tmp/cc-socks/456.sock"],
  ])("accepts and binds a fresh resume report on %s", async (_label, resumedPath) => {
    const server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
      publicDir: mkdtempSync(join(tmpdir(), "vox-resume-public-")), home: privateHome(),
      validateSessionSocket: () => Promise.resolve(123),
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    await server.listen();
    const socket = requireSocket(server.socketPath);
    const send = (id: string, path: string) => postSocketJson(socket, "/api/session-report", report(id, path));
    const bind = (id: string, commandId: string) => postSocketJson(socket, "/api/surface/commands", {
      surface, command: { type: "command", id: commandId, name: "session.bind", args: { sessionId: id } },
    });
    try {
      expect((await send("old", "/tmp/cc-socks/123.sock")).status).toBe(200);
      expect((await bind("old", "first")).body).toMatchObject({ type: "ack" });
      expect((await send("new", "/tmp/cc-socks/123.sock")).status).toBe(200);
      expect(server.boundSession?.sessionId).toBe("new");
      const resumed = report("old", resumedPath);
      expect((await postSocketJson(socket, "/api/session-report", resumed)).status).toBe(200);
      expect((await bind("old", "resume")).body).toMatchObject({ type: "ack" });
      expect(server.boundSession?.sessionId).toBe("old");
      const call = await postSocketJson(socket, "/api/surface/commands", {
        surface, command: { type: "command", id: "call", name: "call.place", args: { sessionId: "old" } },
      });
      expect(call.body).toMatchObject({ type: "ack", result: { outcome: "placing" } });
    } finally { await server.close(); }
  });
});

describe("ordering survives a failed inbox check", () => {
  it("keeps a newer report when an older bind check fails late", async () => {
    let checks = 0;
    let rejectOld: () => void = () => { throw new Error("check did not start"); };
    const blocked = new Promise<number>((_resolve, reject) => { rejectOld = () => { reject(new Error("old check failed")); }; });
    const server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
      publicDir: mkdtempSync(join(tmpdir(), "vox-check-race-")), home: privateHome(),
      validateSessionSocket: () => { checks += 1; return checks === 2 ? blocked : Promise.resolve(123); },
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    await server.listen();
    const socket = requireSocket(server.socketPath);
    const path = "/tmp/cc-socks/123.sock";
    const send = (id: string, sequence: number) => postSocketJson(socket, "/api/session-report", { ...report(id, path), sequence });
    const bind = (id: string, commandId: string) => postSocketJson(socket, "/api/surface/commands", { surface, command: { type: "command", id: commandId, name: "session.bind", args: { sessionId: id } } });
    try {
      expect((await send("old", 1)).status).toBe(200);
      const oldBind = bind("old", "old-bind");
      await vi.waitFor(() => { expect(checks).toBe(2); });
      expect((await send("new", 2)).status).toBe(200);
      rejectOld();
      expect((await oldBind).body).toMatchObject({ type: "rejected" });
      expect((await bind("new", "new-bind")).body).toMatchObject({ type: "ack" });
      expect(server.boundSession?.sessionId).toBe("new");
    } finally { await server.close(); }
  });

  it("drops credentials but refuses an older report after a failed bind", async () => {
    let reachable = true;
    const server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
      publicDir: mkdtempSync(join(tmpdir(), "vox-failed-check-")), home: privateHome(),
      validateSessionSocket: () => reachable ? Promise.resolve(123) : Promise.reject(new Error("socket gone")),
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    await server.listen();
    const socket = requireSocket(server.socketPath);
    const path = "/tmp/cc-socks/123.sock";
    const send = (id: string, sequence: number) => postSocketJson(socket, "/api/session-report", { ...report(id, path), sequence });
    const bind = (id: string, commandId: string) => postSocketJson(socket, "/api/surface/commands", { surface, command: { type: "command", id: commandId, name: "session.bind", args: { sessionId: id } } });
    try {
      expect((await send("old", 10)).status).toBe(200);
      reachable = false;
      expect((await bind("old", "failed-check")).body).toMatchObject({ type: "rejected" });
      reachable = true;
      expect((await bind("old", "credentials-gone")).body).toMatchObject({ type: "rejected" });
      expect((await send("stale", 9)).status).toBe(400);
      expect((await send("fresh", 11)).status).toBe(200);
      expect((await bind("fresh", "fresh-bind")).body).toMatchObject({ type: "ack" });
    } finally { await server.close(); }
  });
});

describe("ordered session reports", () => {
  it("does not finish binding an id retired while its socket validation was pending", async () => {
    let calls = 0;
    let release: () => void = () => undefined;
    const delayed = new Promise<number>((resolve) => { release = () => { resolve(123); }; });
    const server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
      publicDir: mkdtempSync(join(tmpdir(), "vox-bind-race-")), home: privateHome(),
      validateSessionSocket: () => { calls += 1; return calls === 2 ? delayed : Promise.resolve(123); },
      commands: { run: () => Promise.resolve(""), close: () => Promise.resolve() },
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    await server.listen();
    const socket = requireSocket(server.socketPath);
    const path = "/fixture/123.sock";
    const send = (sessionId: string, sequence: number) => postSocketJson(socket, "/api/session-report", { sessionId, socketPath: path, cwd: "/fixture", token: "fixture-only", sequence });
    try {
      expect((await send("old", 1)).status).toBe(200);
      const bind = postSocketJson(socket, "/api/surface/commands", { surface, command: { type: "command", id: "bind-race", name: "session.bind", args: { sessionId: "old" } } });
      await vi.waitFor(() => { expect(calls).toBe(2); });
      expect((await send("new", 2)).status).toBe(200);
      release();
      const result = await bind;
      expect(result.body).toMatchObject({ type: "rejected" });
      expect(server.boundSession?.sessionId).not.toBe("old");
    } finally { release(); await server.close(); }
  });

  it("does not let an older validation finish after retirement and revive the old report", async () => {
    let calls = 0;
    let release: () => void = () => { throw new Error("validation did not start"); };
    const blocked = new Promise<number>((resolve) => { release = () => { resolve(123); }; });
    const server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
      publicDir: mkdtempSync(join(tmpdir(), "vox-order-race-")), home: privateHome(),
      validateSessionSocket: () => { calls += 1; return calls === 2 ? blocked : Promise.resolve(123); },
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    await server.listen();
    const socket = requireSocket(server.socketPath);
    const path = "/tmp/cc-socks/123.sock";
    const body = (sequence: number) => ({ ...report("old", path), sequence });
    try {
      expect((await postSocketJson(socket, "/api/session-report", body(1))).status).toBe(200);
      const delayed = postSocketJson(socket, "/api/session-report", body(2));
      await vi.waitFor(() => { expect(calls).toBe(2); });
      expect((await postSocketJson(socket, "/api/session-retirement", { sessionId: "old", socketPath: path, sequence: 3 })).status).toBe(200);
      release();
      expect((await delayed).status).toBe(400);
      const bind = await postSocketJson(socket, "/api/surface/commands", { surface, command: { type: "command", id: "stale-bind", name: "session.bind", args: { sessionId: "old" } } });
      expect(bind.body).toMatchObject({ type: "rejected" });
    } finally { release(); await server.close(); }
  });

  it("refuses a delayed report from before a module reload", async () => {
    const server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
      publicDir: mkdtempSync(join(tmpdir(), "vox-module-order-")), home: privateHome(),
      validateSessionSocket: () => Promise.resolve(123),
    });
    await server.listen();
    const socket = requireSocket(server.socketPath);
    const path = "/tmp/cc-socks/123.sock";
    try {
      expect((await postSocketJson(socket, "/api/session-report", { ...report("old", path), sequence: 1 })).status).toBe(200);
      expect((await postSocketJson(socket, "/api/session-report", { ...report("new", path), sequence: 3 })).status).toBe(200);
      expect((await postSocketJson(socket, "/api/session-report", { ...report("old", path), sequence: 2 })).status).toBe(400);
    } finally { await server.close(); }
  });

  it("rejects a delayed report after retirement and follows rapid A to B to A", async () => {
    const server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
      publicDir: mkdtempSync(join(tmpdir(), "vox-order-public-")), home: privateHome(),
      validateSessionSocket: () => Promise.resolve(123),
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    await server.listen();
    const socket = requireSocket(server.socketPath);
    const path = "/tmp/cc-socks/123.sock";
    const ordered = (id: string, sequence: number) => ({ ...report(id, path), sequence });
    const send = (id: string, sequence: number) => postSocketJson(socket, "/api/session-report", ordered(id, sequence));
    const retire = (id: string, sequence: number) => postSocketJson(socket, "/api/session-retirement", { sessionId: id, socketPath: path, sequence });
    const bind = (id: string) => postSocketJson(socket, "/api/surface/commands", { surface, command: { type: "command", id: `bind-${id}`, name: "session.bind", args: { sessionId: id } } });
    try {
      expect((await send("a", 1)).status).toBe(200);
      expect((await bind("a")).body).toMatchObject({ type: "ack" });
      expect((await retire("a", 3)).status).toBe(200);
      expect((await send("a", 2)).status).toBe(400);
      expect((await send("b", 4)).status).toBe(200);
      expect((await retire("b", 5)).status).toBe(200);
      expect((await send("a", 6)).status).toBe(200);
      expect(server.boundSession?.sessionId).toBe("a");
      expect((await retire("b", 5)).status).toBe(200);
      expect(server.boundSession?.sessionId).toBe("a");
      expect((await send("a", 2)).status).toBe(400);
    } finally { await server.close(); }
  });
});

describe("Call when inbox ownership cannot be checked on this platform", () => {
  it("resolves Call using a fake claude agents listing on an unsupported host", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vox-listed-inbox-"));
    const inbox = createServer();
    await new Promise<void>((resolve) => inbox.listen(join(dir, "123.sock"), resolve));
    const calls: string[][] = [];
    const server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
      publicDir: mkdtempSync(join(tmpdir(), "vox-unsupported-public-")), home: privateHome(),
      socketValidationSupported: () => Promise.resolve(false),
      listingSocketDir: dir,
      commands: { run: (file, args) => {
        calls.push([file, ...args]);
        return Promise.resolve(file === "claude" ? JSON.stringify([{ kind: "interactive", pid: 123, sessionId: "listed-session", cwd: "/tmp" }]) : "");
      }, close: () => Promise.resolve() },
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    await server.listen();
    const socket = requireSocket(server.socketPath);
    try {
      const call = await postSocketJson(socket, "/api/surface/commands", { surface, command: { type: "command", id: "call-listing", name: "call.place", args: { sessionId: "listed-session" } } });
      expect(call.body).toMatchObject({ type: "ack", result: { outcome: "placing" } });
      expect(calls).toContainEqual(["claude", "agents", "--json"]);
      expect(server.boundSession?.sessionId).toBe("listed-session");
    } finally {
      await server.close();
      await new Promise<void>((resolve) => inbox.close(() => { resolve(); }));
    }
  });

  it("does not fall back when ownership checking is available but validation fails", async () => {
    const lookups: string[] = [];
    const server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
      publicDir: mkdtempSync(join(tmpdir(), "vox-refusal-public-")), home: privateHome(),
      socketValidationSupported: () => Promise.resolve(true),
      validateSessionSocket: () => Promise.reject(new Error("ownership failed")),
      resolveListedSession: (id) => { lookups.push(id); return Promise.reject(new Error("must not list")); },
    });
    await server.listen();
    const socket = requireSocket(server.socketPath);
    try {
      expect((await postSocketJson(socket, "/api/session-report", report("session", "/tmp/cc-socks/123.sock"))).status).toBe(400);
      const call = await postSocketJson(socket, "/api/surface/commands", { surface, command: { type: "command", id: "call-refused", name: "call.place", args: { sessionId: "session" } } });
      expect(call.body).toMatchObject({ type: "rejected" });
      expect(lookups).toEqual([]);
      expect(server.boundSession).toBeNull();
    } finally { await server.close(); }
  });

  it("uses the listing for Call without accepting a report or exposing listing binds", async () => {
    const lookups: string[] = [];
    const server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
      publicDir: mkdtempSync(join(tmpdir(), "vox-unsupported-public-")), home: privateHome(),
      socketValidationSupported: () => Promise.resolve(false),
      resolveListedSession: (id) => { lookups.push(id); return Promise.resolve({ sessionId: id, cwd: "/tmp", label: "tmp", socketPath: "/tmp/fake.sock", token: null, interrupt: { kind: "none" } }); },
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    await server.listen();
    const socket = requireSocket(server.socketPath);
    try {
      expect((await postSocketJson(socket, "/api/session-report", {})).status).toBe(501);
      const call = await postSocketJson(socket, "/api/surface/commands", { surface, command: { type: "command", id: "call", name: "call.place", args: { sessionId: "listed-session" } } });
      expect(call.body).toMatchObject({ type: "ack", result: { outcome: "placing" } });
      expect(lookups).toEqual(["listed-session"]);
      expect(server.boundSession?.sessionId).toBe("listed-session");
    } finally { await server.close(); }
  });
});
