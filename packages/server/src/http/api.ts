/**
 * The server's JSON API under `/api/*` for the terminal side: `GET /api/health` (the bridge is up,
 * and its version and run, which `vox doctor` and the launcher read; the run lets `doctor` tell
 * whether the bridge on the TCP port and the one on the private socket are the same process), the
 * `say` tool endpoint that Claude reaches through the stdio MCP server or the `vox` shell command,
 * the `ready` tool endpoint (private socket only), where an agent gets a call ready for its own
 * session without starting it, and
 * `POST /api/reply-token`, where the bound session's plugin fetches the live call's reply token
 * and the hidden row that hands it to the main conversation. Everything that reads
 * or controls the bridge's state goes through the surface contract instead (the WebSocket at
 * `/api/surface`, the polling snapshot and `POST /api/surface/commands`): there is no second
 * state or control route here.
 *
 * This module is transport glue only. It validates requests at the trust boundary and hands
 * typed values to injected dependencies; it owns no session or delegation state.
 *
 * Requests that carry a browser `Origin` header naming anything other than the bridge's own
 * origin are rejected, so a web page on another site, or on another local port, cannot drive the
 * local bridge (CSRF / DNS rebinding).
 * The router applies that check to every request at its entry point (see `router.ts`);
 * {@link registerLocalPost} repeats it per route so a route tested on its own, or mounted on
 * another router one day, still refuses. Non-browser callers (curl, the MCP server) send no
 * `Origin` and are unaffected. The check matters most for the tool endpoints, which also take
 * form-encoded bodies: a browser may send a form post to another site without a CORS preflight,
 * so the `Origin` check is what stops it.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { readyRequestSchema, SAY_RESULT_TEXT, sayShape, type ReadyResult, type ReplyTokenAnswer, type SayOutcome } from "@agtvox/contracts";
import { readPackageIdentity } from "../package-version.js";
import { isBridgeOrigin, sendJson, sendText, type RequestContext, type Router } from "./router.js";

/** Thrown when a call cannot start because voice is unavailable by configuration (e.g. no API key). */
export class VoiceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceUnavailableError";
  }
}

/**
 * A `say` tool call (MCP server or shell command): the text to speak and the asking agent session.
 * Claude Code replies carry a call reply token. Shell replies carry the session and request IDs,
 * and the bridge routes them to the call that delegated the request.
 */
export interface SayCall {
  /** The asking session, null when the caller could not identify it. */
  readonly sessionId: string | null;
  /** Text Claude wants spoken: guided to six sentences at most, bounded only by `SAY_MAX_CHARS`. */
  readonly text: string;
  /**
   * The reply token the call carried, absent when it carried none. Checked by the bridge, never
   * logged or forwarded.
   */
  readonly replyToken?: string;
  readonly requestId?: string;
  readonly shellSessionId?: string;
}

/** Everything the API needs from the rest of the server. */
export interface ApiDeps {
  /**
   * Takes a `say` call from Claude's tool (MCP server or shell command) and reports what became
   * of it; the outcome is the tool's answer, so the caller learns when it was not spoken.
   */
  readonly say: (call: SayCall, listener: RequestContext["listener"], signal: AbortSignal) => SayOutcome | Promise<SayOutcome>;
  /**
   * The live call's reply token and its call-start row for `sessionId`, which must be the bound
   * session's exact id while a call is live; anything else answers both null.
   */
  readonly replyToken: (sessionId: string) => ReplyTokenAnswer;
  /**
   * Gets a call ready for the asking agent's own session (`sessionId`), binding an idle bridge
   * there; never starts, places, moves or ends a call. The decision is the tool's answer.
   */
  readonly ready: (sessionId: string, signal: AbortSignal) => Promise<ReadyResult>;
  /** This bridge process's run id, as its state snapshot names it. */
  readonly run: string;
}

/**
 * How long `ready` may take to decide before it gives up binding anything. Shorter than the
 * clients' own wait (`ready-command.ts`) by more than the page-raise allowance, so a caller that
 * timed out never finds the bridge bound afterwards.
 */
export const READY_SERVER_DEADLINE_MS = 12_000;

const replyTokenRequestSchema = z.strictObject({ sessionId: z.string().min(1) });

const sessionIdField = z.string().nullish();

const sayRequestSchema = z.object({ ...sayShape, sessionId: sessionIdField });

/** Result of reading and validating a JSON request body. */
type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

/**
 * The media type `curl --data-urlencode` sends. The tool endpoints accept it beside JSON so the
 * `vox` shell command needs no JSON encoder (and no Node startup) per call.
 */
const FORM_MEDIA_TYPE = "application/x-www-form-urlencoded";

/** Reads a tool call's fields from a form-encoded or JSON body; each form field is a string. */
async function readToolCall(ctx: RequestContext): Promise<unknown> {
  if (ctx.contentType === FORM_MEDIA_TYPE) return Object.fromEntries(new URLSearchParams(await ctx.text()));
  return ctx.json();
}

/** Reads and validates the body; on failure sends the 400 response itself and returns `ok: false`. */
export async function parseBody<S extends z.ZodType>(
  schema: S,
  res: ServerResponse,
  ctx: RequestContext,
  read: (ctx: RequestContext) => Promise<unknown> = (c) => c.json(),
): Promise<Parsed<z.output<S>>> {
  let raw: unknown;
  try {
    raw = await read(ctx);
  } catch {
    sendJson(res, 400, { error: "request body is not valid JSON" });
    return { ok: false };
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    sendJson(res, 400, {
      error: result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
    });
    return { ok: false };
  }
  return { ok: true, value: result.data };
}

/**
 * Registers a POST route that first rejects browser origins other than the bridge's own. Shared with the other
 * `/api/*` route modules so every state-changing route gets the same guard.
 */
export function registerLocalPost(
  router: Router,
  path: string,
  handler: (res: ServerResponse, ctx: RequestContext, req: IncomingMessage) => Promise<void>,
  options: { readonly socketOnly?: boolean } = {},
): void {
  router.on("POST", path, async (req, res, ctx) => {
    // Session handoffs confer authority and are never available to a browser or TCP peer.
    if (options.socketOnly === true && ctx.listener !== "socket") {
      sendText(res, 404, "not found");
      return;
    }
    if (!isBridgeOrigin(req.headers.origin, req.socket.localPort ?? 0)) {
      sendJson(res, 403, { error: "cross-origin requests are not allowed" });
      return;
    }
    await handler(res, ctx, req);
  });
}

/** Signals a client that disconnected before its response could be written. */
export function disconnectSignal(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  if (res.destroyed) controller.abort();
  else {
    const closed = (): void => { if (!res.writableFinished) controller.abort(); };
    res.once("close", closed);
    res.once("finish", () => { res.off("close", closed); });
  }
  return controller.signal;
}

/** Mounts the terminal side's `/api/*` routes (health and `say`); the surface routes mount themselves. */
export function registerApiRoutes(router: Router, deps: ApiDeps): void {
  router.on("GET", "/api/health", (_req, res) => {
    sendJson(res, 200, { ok: true, ...readPackageIdentity(), run: deps.run });
  });

  registerLocalPost(router, "/api/tools/say", async (res, ctx) => {
    const parsed = await parseBody(sayRequestSchema, res, ctx, readToolCall);
    if (!parsed.ok) return;
    const { sessionId, session, text, replyToken, requestId } = parsed.value;
    const outcome = await deps.say({
      sessionId: session ?? sessionId ?? null,
      ...(session === undefined ? {} : { shellSessionId: session }),
      ...(requestId === undefined ? {} : { requestId }),
      text,
      ...(replyToken === undefined ? {} : { replyToken }),
    }, ctx.listener, disconnectSignal(res));
    if (res.destroyed) return;
    // Older clients read an unknown 200 outcome as sent, but show a rejection's body.
    if (outcome === "reply-token-refused" || outcome === "reply-unavailable") {
      sendJson(res, outcome === "reply-token-refused" ? 403 : 503, { ok: false, outcome, error: SAY_RESULT_TEXT[outcome] });
      return;
    }
    sendJson(res, 200, { ok: true, outcome });
  });

  // Binding confers authority over where a call goes, so only a terminal caller on the private
  // socket may ask; a TCP or browser peer gets the same 404 as an unknown path.
  registerLocalPost(router, "/api/tools/ready", async (res, ctx) => {
    const parsed = await parseBody(readyRequestSchema, res, ctx);
    if (!parsed.ok) return;
    // Nothing binds once the caller has gone or stopped waiting; see READY_SERVER_DEADLINE_MS.
    const signal = AbortSignal.any([disconnectSignal(res), AbortSignal.timeout(READY_SERVER_DEADLINE_MS)]);
    const result = await deps.ready(parsed.value.sessionId, signal);
    if (res.destroyed) return;
    sendJson(res, 200, result);
  }, { socketOnly: true });

  registerLocalPost(router, "/api/reply-token", async (res, ctx) => {
    const parsed = await parseBody(replyTokenRequestSchema, res, ctx);
    if (!parsed.ok) return;
    sendJson(res, 200, deps.replyToken(parsed.value.sessionId));
  }, { socketOnly: true });
}
