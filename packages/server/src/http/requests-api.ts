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
 * them), so they live under neither `/hooks/` nor `/api/tools/`. Transport glue only: each body is
 * read tolerantly (surrounding whitespace trimmed, unknown fields dropped, a missing drop reason
 * taken as empty, ids bounded), then validated against the agent leg's shared claim wire data
 * (`agent-envelopes.ts` in `@agtvox/contracts`) and handed to the bound session's adapter.
 * Every route is private-socket-only because claiming or reporting a request changes what the
 * bridge believes entered the session. Session and request ids identify the hand-off; they do not
 * authorize a TCP caller to change its lifecycle.
 *
 * @see ../../../contracts/src/agent-envelopes.ts
 */
import type { ServerResponse } from "node:http";
import { z } from "zod";
import { parseBody, registerLocalPost } from "./api.js";
import { sendJson, type Router } from "./router.js";
import {
  REQUEST_CLAIM_PATH, REQUEST_DELIVERED_PATH, REQUEST_DROPPED_PATH,
  REQUEST_DROPPED_REASON_MAX_CHARS,
  requestClaimSchema,
  requestDeliveredSchema,
  requestDroppedSchema,
  type RequestClaim,
  type RequestClaimed,
  type RequestDelivered,
  type RequestDropped,
  type SpokenRequest,
} from "@agtvox/contracts";

export { REQUEST_CLAIM_PATH } from "@agtvox/contracts";
export { REQUEST_DELIVERED_PATH } from "@agtvox/contracts";
export { REQUEST_DROPPED_PATH } from "@agtvox/contracts";

const sessionIdField = z.string().trim().min(1).max(128);
const requestIdField = z.string().trim().min(1).max(128);

const claimRequestSchema = z.object({ sessionId: sessionIdField }).pipe(requestClaimSchema);
const deliveredRequestSchema = z.object({ sessionId: sessionIdField, requestId: requestIdField }).pipe(requestDeliveredSchema);
const droppedRequestSchema = z
  .object({
    sessionId: sessionIdField,
    requestId: requestIdField,
    reason: z.string().trim().max(REQUEST_DROPPED_REASON_MAX_CHARS).default(""),
  })
  .pipe(requestDroppedSchema);

/** What the request routes need from the server: the bound session's adapter's route methods. */
export interface RequestRouteDeps {
  /**
   * Hands the next pending request to the bound session that claims it, or null when none waits
   * or the claimer is not the bound session. Records the poll either way for a bound session.
   */
  readonly claim: (claim: RequestClaim) => SpokenRequest | null;
  /** Reports a claimed request entered the session; false when the reporter is not the bound session. */
  readonly delivered: (report: RequestDelivered) => boolean;
  /** Reports the session refused a claimed request; false when the reporter is not the bound session. */
  readonly dropped: (report: RequestDropped) => boolean;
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
    const answer: RequestClaimed = { request: deps.claim(parsed.value) };
    sendJson(res, 200, answer);
  }, { socketOnly: true });

  registerLocalPost(router, REQUEST_DELIVERED_PATH, async (res, ctx) => {
    const parsed = await parseBody(deliveredRequestSchema, res, ctx);
    if (!parsed.ok) return;
    if (!deps.delivered(parsed.value)) {
      rejectUnbound(res);
      return;
    }
    sendJson(res, 200, { ok: true });
  }, { socketOnly: true });

  registerLocalPost(router, REQUEST_DROPPED_PATH, async (res, ctx) => {
    const parsed = await parseBody(droppedRequestSchema, res, ctx);
    if (!parsed.ok) return;
    if (!deps.dropped(parsed.value)) {
      rejectUnbound(res);
      return;
    }
    sendJson(res, 200, { ok: true });
  }, { socketOnly: true });
}
