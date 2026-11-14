/** Private reports let the bridge follow a resumed session and retire the cleared session. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { AgentVoxServer } from "../../src/server.js";
import { privateHome } from "../support/private-home.js";
import { postSocketJson, requireSocket } from "./helpers.js";

const surface = { host: "claude-code", role: "control", id: "band" };
const report = (sessionId: string, socketPath: string) => ({ sessionId, socketPath, cwd: "/tmp", token: "fake-token" });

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
      expect((await postSocketJson(socket, "/api/session-report", report("old", "/tmp/cc-socks/123.sock"))).status).toBe(400);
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
