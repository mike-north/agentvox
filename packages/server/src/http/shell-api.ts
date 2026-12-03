/**
 * Private socket routes for shell session lifecycle and one waiting request claim. This module
 * validates transport input and owns no queue or binding state.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { z } from "zod";
import { listenInputSchema, shellSessionIdSchema, userNameSchema } from "@agtvox/contracts";
import type { Router } from "./router.js";
import { sendJson } from "./router.js";
import { disconnectSignal, parseBody, registerLocalPost } from "./api.js";
import type { ListenResult } from "../shell/adapter.js";

const sessionInput = z.strictObject({ sessionId: shellSessionIdSchema });
const listenInput = sessionInput.extend({ timeout: listenInputSchema.shape.timeout, claimId: listenInputSchema.shape.claimId.unwrap() });

const receiptInput = sessionInput.extend({ claimId: listenInput.shape.claimId, requestId: z.string().min(1) });
const mintInput = sessionInput.extend({ user: userNameSchema.nullable() });

export interface ShellRouteDeps {
  readonly start: (id: string, signal: AbortSignal) => boolean | Promise<boolean>;
  readonly end: (id: string, signal: AbortSignal) => boolean | Promise<boolean>;
  readonly listen: (id: string, timeoutMs: number, signal: AbortSignal, claimId: string) => Promise<ListenResult>;
  readonly receipt: (id: string, claimId: string, requestId: string) => boolean;
  readonly mint: (id: string, user: string | null, signal: AbortSignal) => Promise<{ link: string } | "unconfigured" | null>;
  readonly status: () => { readonly id: string; readonly waiting: boolean; readonly queued: number } | null;
}

export function registerShellRoutes(router: Router, deps: ShellRouteDeps): void {
  registerLocalPost(router, "/api/shell/start", async (res, ctx) => {
    const parsed = await parseBody(sessionInput, res, ctx);
    if (!parsed.ok) return;
    const started = await deps.start(parsed.value.sessionId, disconnectSignal(res));
    if (res.destroyed) return;
    if (!started) {
      sendJson(res, 409, { error: "A call is active or starting; hang it up before binding another session." });
      return;
    }
    sendJson(res, 200, { sessionId: parsed.value.sessionId });
  }, { socketOnly: true });

  registerLocalPost(router, "/api/shell/end", async (res, ctx) => {
    const parsed = await parseBody(sessionInput, res, ctx);
    if (!parsed.ok) return;
    const ended = await deps.end(parsed.value.sessionId, disconnectSignal(res));
    if (res.destroyed) return;
    if (!ended) {
      sendJson(res, 409, { error: "Wrong or ended shell session" });
      return;
    }
    sendJson(res, 200, { ok: true });
  }, { socketOnly: true });

  registerLocalPost(router, "/api/tools/listen", async (res, ctx) => {
    const parsed = await parseBody(listenInput, res, ctx);
    if (!parsed.ok) return;
    const { sessionId, timeout, claimId } = parsed.value;
    const result = await deps.listen(sessionId, timeout * 1000, disconnectSignal(res), claimId);
    if (res.writableEnded || res.destroyed) return;
    if (result.outcome === "wrong-session") res.setHeader("Connection", "close");
    sendJson(res, result.outcome === "wrong-session" ? 409 : 200, result);
  }, { socketOnly: true });

  registerLocalPost(router, "/api/tools/listen/receipt", async (res, ctx) => {
    const parsed = await parseBody(receiptInput, res, ctx);
    if (!parsed.ok || res.destroyed) return;
    const { sessionId, claimId, requestId } = parsed.value;
    const ok = deps.receipt(sessionId, claimId, requestId);
    sendJson(res, ok ? 200 : 409, { ok });
  }, { socketOnly: true });

  registerLocalPost(router, "/api/shell/invitation", async (res, ctx) => {
    const parsed = await parseBody(mintInput, res, ctx);
    if (!parsed.ok) return;
    const { sessionId, user } = parsed.value;
    try {
      const result = await deps.mint(sessionId, user, disconnectSignal(res));
      if (res.destroyed) return;
      if (result === null) sendJson(res, 409, { error: "Wrong or ended shell session" });
      else sendJson(res, 200, result === "unconfigured" ? { link: null } : result);
    } catch (err) {
      if (!res.destroyed) sendJson(res, 409, { error: err instanceof Error ? err.message : "Could not mint a session invitation" });
    }
  }, { socketOnly: true });

  router.on("GET", "/api/shell/status", (_req, res, ctx) => {
    if (ctx.listener !== "socket") { sendJson(res, 404, { error: "not found" }); return; }
    sendJson(res, 200, { shell: deps.status() });
  });
}
