/**
 * Private socket routes for shell session lifecycle and one waiting request claim. This module
 * validates transport input and owns no queue or binding state.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { errorMessage } from "../util/error-message.js";
import { z } from "zod";
import { LISTEN_DELIVERY_PATHS, LISTEN_PATH, LISTEN_RECEIPT_PATH, SHELL_INVITATION_PATH, SHELL_LIFECYCLE_PATHS, SHELL_STATUS_PATH, LISTEN_RECEIPTS_HEADER, LISTEN_REPLY_NOTICE_RECEIPT, type ShellEndCallerNotice, type shellEndResultSchema, type shellStatusSchema, listenInputSchema, shellSessionIdSchema, userNameSchema } from "@agtvox/contracts";
import { CommandRefusal } from "../bridge/commands.js";
import type { Router } from "./router.js";
import { sendJson } from "./router.js";
import { disconnectSignal, parseBody, registerLocalPost } from "./api.js";
import type { ListenResult } from "../shell/adapter.js";

type ShellEndResult = z.infer<typeof shellEndResultSchema>;

const sessionInput = z.strictObject({ sessionId: shellSessionIdSchema });
const listenInput = sessionInput.extend({ timeout: listenInputSchema.shape.timeout, claimId: listenInputSchema.shape.claimId.unwrap() });

const deliveryInput = sessionInput.extend({ deliveryId: z.uuidv4() });
const mintInput = sessionInput.extend({ user: userNameSchema.nullable() });
const startInput = mintInput.extend({ user: mintInput.shape.user.default(null) });

export interface ShellRouteDeps {
  readonly start: (id: string, user: string | null, signal: AbortSignal) => Promise<{ link: string | null } | null>;
  readonly startResult: (id: string) => { link: string | null } | null;
  /** Ends the session and answers what its caller was told; null for a wrong or ended session. */
  readonly end: (id: string, signal: AbortSignal) => ShellEndCallerNotice | null | Promise<ShellEndCallerNotice | null>;
  readonly listen: (id: string, timeoutMs: number, signal: AbortSignal, claimId: string, acceptsReplyNotices: boolean) => Promise<ListenResult>;
  readonly validateDelivery: (id: string, deliveryId: string) => "current" | "wrong-session" | "delivery-expired";
  readonly beginOutput: (id: string, deliveryId: string) => "current" | "wrong-session" | "delivery-expired";
  readonly confirmOutput: (deliveryId: string) => void;
  readonly mint: (id: string, user: string | null, signal: AbortSignal) => Promise<{ link: string } | "unconfigured" | null>;
  readonly status: () => z.output<typeof shellStatusSchema>["shell"];
}

export function registerShellRoutes(router: Router, deps: ShellRouteDeps): void {
  registerLocalPost(router, SHELL_LIFECYCLE_PATHS.start, async (res, ctx) => {
    const parsed = await parseBody(startInput, res, ctx);
    if (!parsed.ok) return;
    const { sessionId, user } = parsed.value;
    try {
      const started = await deps.start(sessionId, user, disconnectSignal(res));
      if (res.destroyed) return;
      if (started === null) sendJson(res, 409, { error: "A call is active or starting, or this session ID was retired." });
      else sendJson(res, 200, { sessionId, ...started });
    } catch (err) {
      if (!res.destroyed) sendJson(res, err instanceof CommandRefusal && err.reason === "not-allowed-now" ? 409 : 502,
        { error: errorMessage(err, "Could not mint a session invitation") });
    }
  }, { socketOnly: true });

  registerLocalPost(router, SHELL_LIFECYCLE_PATHS["start-result"], async (res, ctx) => {
    const parsed = await parseBody(sessionInput, res, ctx);
    if (!parsed.ok || res.destroyed) return;
    const { sessionId } = parsed.value;
    const result = deps.startResult(sessionId);
    if (result === null) sendJson(res, 409, { error: "No recoverable start result for this session ID" });
    else sendJson(res, 200, { sessionId, ...result });
  }, { socketOnly: true });

  registerLocalPost(router, SHELL_LIFECYCLE_PATHS.end, async (res, ctx) => {
    const parsed = await parseBody(sessionInput, res, ctx);
    if (!parsed.ok) return;
    const callerNotice = await deps.end(parsed.value.sessionId, disconnectSignal(res));
    if (res.destroyed) return;
    if (callerNotice === null) {
      sendJson(res, 409, { error: "Wrong or ended shell session" });
      return;
    }
    sendJson(res, 200, { ok: true, callerNotice } satisfies ShellEndResult);
  }, { socketOnly: true });

  registerLocalPost(router, LISTEN_PATH, async (res, ctx, req) => {
    const parsed = await parseBody(listenInput, res, ctx);
    if (!parsed.ok) return;
    const { sessionId, timeout, claimId } = parsed.value;
    const acceptsReplyNotices = req.headers[LISTEN_RECEIPTS_HEADER] === LISTEN_REPLY_NOTICE_RECEIPT;
    const result = await deps.listen(sessionId, timeout * 1000, disconnectSignal(res), claimId, acceptsReplyNotices);
    if (res.writableEnded || res.destroyed) return;
    if (result.outcome === "wrong-session") res.setHeader("Connection", "close");
    sendJson(res, result.outcome === "wrong-session" ? 409 : 200, result);
  }, { socketOnly: true });

  for (const [path, check] of [["validate", deps.validateDelivery], ["output", deps.beginOutput]] as const) {
    registerLocalPost(router, LISTEN_DELIVERY_PATHS[path], async (res, ctx) => {
      const parsed = await parseBody(deliveryInput, res, ctx);
      if (!parsed.ok || res.destroyed) return;
      const { sessionId, deliveryId } = parsed.value;
      const outcome = check(sessionId, deliveryId);
      sendJson(res, outcome === "current" ? 200 : outcome === "wrong-session" ? 409 : 410, { outcome });
    }, { socketOnly: true });
  }

  registerLocalPost(router, LISTEN_RECEIPT_PATH, async (res, ctx) => {
    const parsed = await parseBody(deliveryInput.pick({ deliveryId: true }), res, ctx);
    if (!parsed.ok || res.destroyed) return;
    deps.confirmOutput(parsed.value.deliveryId);
    sendJson(res, 200, { ok: true });
  }, { socketOnly: true });

  registerLocalPost(router, SHELL_INVITATION_PATH, async (res, ctx) => {
    const parsed = await parseBody(mintInput, res, ctx);
    if (!parsed.ok) return;
    const { sessionId, user } = parsed.value;
    try {
      const result = await deps.mint(sessionId, user, disconnectSignal(res));
      if (res.destroyed) return;
      if (result === null) sendJson(res, 409, { error: "Wrong or ended shell session" });
      else sendJson(res, 200, result === "unconfigured" ? { link: null } : result);
    } catch (err) {
      if (!res.destroyed) sendJson(res, 409, { error: errorMessage(err, "Could not mint a session invitation") });
    }
  }, { socketOnly: true });

  router.on("GET", SHELL_STATUS_PATH, (_req, res, ctx) => {
    if (ctx.listener !== "socket") { sendJson(res, 404, { error: "not found" }); return; }
    sendJson(res, 200, { shell: deps.status() });
  });
}
