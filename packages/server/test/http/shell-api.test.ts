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
import { z } from "zod";
import { registerShellRoutes } from "../../src/http/shell-api.js";
import { Router } from "../../src/http/router.js";
import { ShellAgentAdapter } from "../../src/shell/adapter.js";
import { socketFetch } from "../../src/socket-http.js";
import { listen, listenPrivately, postSocketJson } from "./helpers.js";

describe("shell routes", () => {
  it("lets a pre-upgrade listener pass a pending notice and receive its next request", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    // The previous client accepts lease fields on requests but rejects them on reply notices.
    const legacyResult = z.discriminatedUnion("outcome", [
      z.object({ outcome: z.literal("request"), deliveryId: z.uuidv4(), expiresAt: z.number().int(),
        request: z.object({ id: z.string(), exchange: z.array(z.object({ speaker: z.enum(["user", "voice"]), text: z.string() })) }) }),
      z.strictObject({ outcome: z.literal("reply-not-heard"), requestId: z.string() }),
    ]);
    const adapter = new ShellAgentAdapter(id);
    const router = new Router();
    registerShellRoutes(router, {
      start: () => Promise.resolve(null), startResult: () => null, end: () => null,
      listen: (...args) => adapter.listen(...args),
      validateDelivery: (_id, deliveryId) => adapter.validateDelivery(deliveryId) ? "current" : "delivery-expired",
      beginOutput: (_id, deliveryId) => adapter.beginOutput(deliveryId) ? "current" : "delivery-expired",
      confirmOutput: (deliveryId) => { adapter.confirmOutput(deliveryId); },
      mint: () => Promise.resolve("unconfigured"), status: () => null,
    });
    const home = mkdtempSync(join(tmpdir(), "vox-shell-compat-"));
    const port = 49171;
    const socket = await listenPrivately(router, home, port);
    try {
      await adapter.post({ id: "completed", exchange: [] });
      const original = await adapter.listen(id, 0);
      if (original.outcome !== "request") throw new Error("missing original request");
      expect(adapter.validateDelivery(original.deliveryId)).toBe(true);
      expect(adapter.reply("completed", () => "sent")).toBe("sent");
      adapter.replyNotHeard("completed");
      await adapter.post({ id: "next", exchange: [] });

      const old = await postSocketJson(socket.path, "/api/tools/listen", { sessionId: id, timeout: 0, claimId: randomUUID() });
      expect(old.status).toBe(200);
      const result = legacyResult.parse(old.body);
      if (result.outcome !== "request") throw new Error("legacy listener did not advance to the queued request");
      expect(result.request.id).toBe("next");
      const delivery = { sessionId: id, deliveryId: result.deliveryId };
      expect((await postSocketJson(socket.path, "/api/tools/listen/validate", delivery)).status).toBe(200);
      expect((await postSocketJson(socket.path, "/api/tools/listen/output", delivery)).status).toBe(200);
      expect((await postSocketJson(socket.path, "/api/tools/listen/receipt", { deliveryId: result.deliveryId })).status).toBe(200);
      expect(adapter.reply("next", () => "sent")).toBe("sent");

      const modern = await socketFetch(port, home)(`http://127.0.0.1:${String(port)}/api/tools/listen`, {
        method: "POST",
        headers: { "content-type": "application/json", "agentvox-listen-receipts": "reply-not-heard" },
        body: JSON.stringify({ sessionId: id, timeout: 0, claimId: randomUUID() }),
      });
      expect(modern.status).toBe(200);
      expect(await modern.json()).toMatchObject({ outcome: "reply-not-heard", requestId: "completed", deliveryId: expect.any(String) as unknown });
    } finally {
      adapter.close();
      await socket.close();
    }
  });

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
      listen: async (...args) => {
        const result = await adapter?.listen(...args) ?? { outcome: "wrong-session" };
        if (holdResponse) {
          reserved();
          await new Promise<void>((resolve) => { args[2].addEventListener("abort", () => { resolve(); }, { once: true }); });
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
