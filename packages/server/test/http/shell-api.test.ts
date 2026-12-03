/**
 * Exercises shell commands through the real router and private socket. The route must preserve
 * FIFO ownership and refuse TCP callers before exposing shell session controls.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { registerShellRoutes } from "../../src/http/shell-api.js";
import { Router } from "../../src/http/router.js";
import { ShellAgentAdapter } from "../../src/shell/adapter.js";
import { listen, listenPrivately, postSocketJson } from "./helpers.js";

describe("shell routes", () => {
  it("binds, claims once, ends, and refuses a stale session", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    let adapter: ShellAgentAdapter | null = null;
    const router = new Router();
    registerShellRoutes(router, {
      start: (sessionId) => { adapter = new ShellAgentAdapter(sessionId); return true; },
      end: (sessionId) => {
        if (adapter?.matches(sessionId) !== true) return false;
        adapter.close();
        return true;
      },
      listen: (sessionId, timeoutMs, signal) => adapter?.listen(sessionId, timeoutMs, signal) ?? Promise.resolve({ outcome: "wrong-session" }),
      status: () => adapter === null ? null : { id: adapter.id, waiting: adapter.waiting, queued: adapter.queuedCount },
    });
    const home = mkdtempSync(join(tmpdir(), "vox-shell-route-"));
    const socket = await listenPrivately(router, home, 49171);
    const tcp = await listen(router);
    try {
      expect((await fetch(`${tcp.baseUrl}/api/shell/start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: id }) })).status).toBe(404);
      expect((await postSocketJson(socket.path, "/api/shell/start", { sessionId: id })).status).toBe(200);
      const current = adapter as ShellAgentAdapter | null;
      if (current === null) throw new Error("shell session not bound");
      await current.post({ id: "request-1", exchange: [{ speaker: "user", text: "Please explain this" }] });
      expect((await postSocketJson(socket.path, "/api/tools/listen", { sessionId: id, timeout: 0 })).body).toMatchObject({ outcome: "request", request: { id: "request-1" } });
      expect((await postSocketJson(socket.path, "/api/shell/end", { sessionId: id })).status).toBe(200);
      expect((await postSocketJson(socket.path, "/api/tools/listen", { sessionId: id, timeout: 0 })).status).toBe(409);
    } finally {
      await tcp.close();
      await socket.close();
    }
  });
});
