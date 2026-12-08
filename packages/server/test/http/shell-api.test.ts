/**
 * Exercises shell commands through the real router and private socket. The route must preserve
 * FIFO ownership and refuse TCP callers before exposing shell session controls.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { request } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { registerShellRoutes } from "../../src/http/shell-api.js";
import { Router } from "../../src/http/router.js";
import { ShellAgentAdapter } from "../../src/shell/adapter.js";
import { listen, listenPrivately, postSocketJson } from "./helpers.js";

describe("shell routes", () => {
  it("bug: a real socket disconnect after reservation loses the oldest request", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    let adapter: ShellAgentAdapter | null = null;
    const router = new Router();
    let holdResponse = false;
    let reserved = (): void => undefined;
    const blocked = new Promise<void>((resolve) => { reserved = resolve; });
    registerShellRoutes(router, {
      start: (sessionId) => { adapter = new ShellAgentAdapter(sessionId); return Promise.resolve({ link: null }); },
      startResult: (sessionId) => adapter?.matches(sessionId) === true ? { link: null } : null,
      end: (sessionId) => {
        if (adapter?.matches(sessionId) !== true) return null;
        adapter.close();
        return "none";
      },
      listen: async (sessionId, timeoutMs, signal, claimId) => {
        const result = await adapter?.listen(sessionId, timeoutMs, signal, claimId) ?? { outcome: "wrong-session" };
        if (holdResponse) {
          reserved();
          await new Promise<void>((resolve) => { signal.addEventListener("abort", () => { resolve(); }, { once: true }); });
        }
        return result;
      },
      validateDelivery: (session, deliveryId) => adapter?.matches(session) !== true ? "wrong-session" : adapter.validateDelivery(deliveryId) ? "current" : "delivery-expired",
      beginOutput: (session, deliveryId) => adapter?.matches(session) !== true ? "wrong-session" : adapter.beginOutput(deliveryId) ? "current" : "delivery-expired",
      confirmOutput: (deliveryId) => { adapter?.confirmOutput(deliveryId); },
      mint: () => Promise.resolve("unconfigured"),
      status: () => adapter === null ? null : { id: adapter.id, waiting: adapter.waiting, queued: adapter.queuedCount },
    });
    const home = mkdtempSync(join(tmpdir(), "vox-shell-route-"));
    const socket = await listenPrivately(router, home, 49171);
    const tcp = await listen(router);
    try {
      expect((await fetch(`${tcp.baseUrl}/api/shell/start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: id }) })).status).toBe(404);
      expect((await postSocketJson(socket.path, "/api/shell/start", { sessionId: id })).status).toBe(200);
      expect((await postSocketJson(socket.path, "/api/shell/start-result", { sessionId: id })).body).toEqual({ sessionId: id, link: null });
      expect((await postSocketJson(socket.path, "/api/shell/start-result", { sessionId: randomUUID() })).status).toBe(409);
      const current = adapter as ShellAgentAdapter | null;
      if (current === null) throw new Error("shell session not bound");
      await current.post({ id: "request-1", exchange: [{ speaker: "user", text: "Please explain this" }] });
      holdResponse = true;
      const claimId = randomUUID();
      const client = request({ socketPath: socket.path, path: "/api/tools/listen", method: "POST",
        headers: { host: "127.0.0.1", "content-type": "application/json" } });
      client.on("error", () => undefined);
      client.end(JSON.stringify({ sessionId: id, timeout: 0, claimId }));
      await blocked;
      const released = new Promise<void>((resolve) => client.once("close", () => { resolve(); }));
      client.destroy();
      await released;
      holdResponse = false;
      const replacement = randomUUID();
      await expect.poll(async () => (await postSocketJson(socket.path, "/api/tools/listen", { sessionId: id, timeout: 0, claimId: replacement })).body)
        .toMatchObject({ outcome: "request", deliveryId: expect.any(String) as unknown, request: { id: "request-1" } });
      expect((await postSocketJson(socket.path, "/api/shell/end", { sessionId: id })).status).toBe(200);
      expect((await postSocketJson(socket.path, "/api/tools/listen", { sessionId: id, timeout: 0, claimId })).status).toBe(409);
    } finally {
      await tcp.close();
      await socket.close();
    }
  });
});
