/** A session report is private to the user's socket and validates its own contract. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Router } from "../../src/http/router.js";
import { registerSessionReportRoute, registerSessionRetirementRoute } from "../../src/http/session-report-api.js";
import { listen, listenPrivately, postSocketJson } from "./helpers.js";

describe("session reports", () => {
  it("accepts a valid report only on the private socket and refuses malformed reports", async () => {
    const home = await mkdtemp(join(tmpdir(), "vox-report-"));
    const router = new Router();
    const seen: unknown[] = [];
    registerSessionReportRoute(router, (report) => { seen.push(report); return Promise.resolve(); });
    const retired: unknown[] = [];
    registerSessionRetirementRoute(router, (retirement) => { retired.push(retirement); return Promise.resolve(); });
    const tcp = await listen(router);
    const socket = await listenPrivately(router, home, 47984);
    try {
      const report = { sessionId: "abc", cwd: "/tmp", socketPath: "/tmp/cc-socks/123.sock", token: "fake-token", instance: "module-one", sequence: 1 };
      expect((await fetch(`${tcp.baseUrl}/api/session-report`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(report) })).status).toBe(404);
      expect((await postSocketJson(socket.path, "/api/session-report", { ...report, token: 123 })).status).toBe(400);
      expect((await postSocketJson(socket.path, "/api/session-report", report)).status).toBe(200);
      expect(seen).toEqual([report]);
      const retirement = { sessionId: "abc", socketPath: "/tmp/cc-socks/123.sock", instance: "module-one", sequence: 2 };
      expect((await fetch(`${tcp.baseUrl}/api/session-retirement`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(retirement) })).status).toBe(404);
      expect((await postSocketJson(socket.path, "/api/session-retirement", { sessionId: "abc" })).status).toBe(400);
      expect((await postSocketJson(socket.path, "/api/session-retirement", retirement)).status).toBe(200);
      expect(retired).toEqual([retirement]);
    } finally {
      await socket.close(); await tcp.close(); await rm(home, { recursive: true, force: true });
    }
  });
});
