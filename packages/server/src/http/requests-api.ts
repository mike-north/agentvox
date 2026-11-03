/**
 * The `/api/requests/*` routes: how the bound Claude Code session's own plugin pulls spoken
 * requests off the bridge and reports what became of them. Three state changes, each its own
 * route:
 *
 *  - `POST /api/requests/claim` `{ sessionId }`: the plugin asks for the next request addressed
 *    to its session and takes ownership of it. Answers `{ request: { id, text } | null }`; a
 *    session the bridge is not bound to always gets `null`. Polling this route is also how the
 *    bridge learns the plugin is attached (see `claude/request-handoff.ts`).
 *  - `POST /api/requests/delivered` `{ sessionId, requestId }`: the claimed request entered the
 *    session as a user turn.
 *  - `POST /api/requests/dropped` `{ sessionId, requestId, reason }`: the session refused to
 *    submit the claimed request; it will not run.
 *
 * These are not hooks (Claude Code does not post them) and not tools (Claude does not call
 * them), so they live under neither `/hooks/` nor `/api/tools/`. Transport glue only: bodies are
 * validated here and typed values handed to the injected dependencies.
 */
import type { ServerResponse } from "node:http";
import { z } from "zod";
import { parseBody, registerLocalPost } from "./api.js";
import { sendJson, type Router } from "./router.js";
import type { ClaudeEvent } from "../claude/events.js";
import type { SpokenRequest } from "@agtvox/contracts";

export const REQUEST_CLAIM_PATH = "/api/requests/claim";
export const REQUEST_DELIVERED_PATH = "/api/requests/delivered";
export const REQUEST_DROPPED_PATH = "/api/requests/dropped";

/** Longest reason a plugin may attach to a dropped request; anything longer is a bug report, not a reason. */
const REASON_MAX_CHARS = 500;

const sessionIdField = z.string().trim().min(1).max(128);
const requestIdField = z.string().trim().min(1).max(128);

const claimRequestSchema = z.object({ sessionId: sessionIdField });
const deliveredRequestSchema = z.object({ sessionId: sessionIdField, requestId: requestIdField });
const droppedRequestSchema = z.object({
  sessionId: sessionIdField,
  requestId: requestIdField,
  reason: z.string().trim().max(REASON_MAX_CHARS).default(""),
});

/** What the request routes need from the server. */
export interface RequestRouteDeps {
  /**
   * Hands the next pending request to the bound session `sessionId`, or null when none waits or
   * the bridge is bound to some other session. Must record the poll either way for a bound session.
   */
  readonly claimRequest: (sessionId: string) => SpokenRequest | null;
  /** True when `sessionId` is the session the bridge is bound to. */
  readonly isBoundSession: (sessionId: string) => boolean;
  /** Receives the `request_received` and `request_dropped` events the plugin reports. */
  readonly onEvent: (event: ClaudeEvent) => void;
}

/** The answer to a report from a session the bridge is not bound to: a stale plugin, not a client bug. */
function rejectUnbound(res: ServerResponse): void {
  sendJson(res, 409, { error: "the bridge is not bound to that session" });
}

/** Mounts the `/api/requests/*` routes on `router`. */
export function registerRequestRoutes(router: Router, deps: RequestRouteDeps): void {
  registerLocalPost(router, REQUEST_CLAIM_PATH, async (res, ctx) => {
    const parsed = await parseBody(claimRequestSchema, res, ctx);
    if (!parsed.ok) return;
    sendJson(res, 200, { request: deps.claimRequest(parsed.value.sessionId) });
  });

  registerLocalPost(router, REQUEST_DELIVERED_PATH, async (res, ctx) => {
    const parsed = await parseBody(deliveredRequestSchema, res, ctx);
    if (!parsed.ok) return;
    const { sessionId, requestId } = parsed.value;
    if (!deps.isBoundSession(sessionId)) {
      rejectUnbound(res);
      return;
    }
    deps.onEvent({ kind: "request_received", sessionId, requestId });
    sendJson(res, 200, { ok: true });
  });

  registerLocalPost(router, REQUEST_DROPPED_PATH, async (res, ctx) => {
    const parsed = await parseBody(droppedRequestSchema, res, ctx);
    if (!parsed.ok) return;
    const { sessionId, requestId, reason } = parsed.value;
    if (!deps.isBoundSession(sessionId)) {
      rejectUnbound(res);
      return;
    }
    deps.onEvent({ kind: "request_dropped", sessionId, requestId, reason });
    sendJson(res, 200, { ok: true });
  });
}
