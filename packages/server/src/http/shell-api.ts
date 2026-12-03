/**
 * Private socket routes for shell session lifecycle and one waiting request claim. This module
 * validates transport input and owns no queue or binding state.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { z } from "zod";
import { listenInputSchema } from "@agtvox/contracts";
import type { Router } from "./router.js";
import { sendJson } from "./router.js";
import { parseBody, registerLocalPost } from "./api.js";
import type { ListenResult } from "../shell/adapter.js";

const sessionInput = z.strictObject({ sessionId: z.uuid() });
const listenInput = sessionInput.extend({ timeout: listenInputSchema.shape.timeout });

export interface ShellRouteDeps {
  readonly start: (id: string) => boolean | Promise<boolean>;
  readonly end: (id: string) => boolean | Promise<boolean>;
  readonly listen: (id: string, timeoutMs: number, signal: AbortSignal) => Promise<ListenResult>;
  readonly status: () => { readonly id: string; readonly waiting: boolean; readonly queued: number } | null;
}

export function registerShellRoutes(router: Router, deps: ShellRouteDeps): void {
  registerLocalPost(router, "/api/shell/start", async (res, ctx) => {
    const parsed = await parseBody(sessionInput, res, ctx);
    if (!parsed.ok) return;
    if (!(await deps.start(parsed.value.sessionId))) {
      sendJson(res, 409, { error: "A call is active or starting; hang it up before binding another session." });
      return;
    }
    sendJson(res, 200, { sessionId: parsed.value.sessionId });
  }, { socketOnly: true });

  registerLocalPost(router, "/api/shell/end", async (res, ctx) => {
    const parsed = await parseBody(sessionInput, res, ctx);
    if (!parsed.ok) return;
    if (!(await deps.end(parsed.value.sessionId))) {
      sendJson(res, 409, { error: "Wrong or ended shell session" });
      return;
    }
    sendJson(res, 200, { ok: true });
  }, { socketOnly: true });

  registerLocalPost(router, "/api/tools/listen", async (res, ctx) => {
    const parsed = await parseBody(listenInput, res, ctx);
    if (!parsed.ok) return;
    const controller = new AbortController();
    const disconnected = (): void => { if (!res.writableEnded) controller.abort(); };
    res.once("close", disconnected);
    try {
      const result = await deps.listen(parsed.value.sessionId, parsed.value.timeout * 1000, controller.signal);
      if (res.writableEnded || res.destroyed) return;
      // A health probe after a terminal session response must reach an accepting listener.
      if (result.outcome === "wrong-session") res.setHeader("Connection", "close");
      sendJson(res, result.outcome === "wrong-session" ? 409 : 200, result);
    } finally {
      res.off("close", disconnected);
    }
  }, { socketOnly: true });

  router.on("GET", "/api/shell/status", (_req, res, ctx) => {
    if (ctx.listener !== "socket") { sendJson(res, 404, { error: "not found" }); return; }
    sendJson(res, 200, { shell: deps.status() });
  });
}
