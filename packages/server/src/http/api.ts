/**
 * The server's JSON API under `/api/*` for the terminal side: `GET /api/health` (the bridge is up,
 * and its version, which `vox doctor` and the launcher read) and the `say` tool endpoint that
 * Claude reaches through the stdio MCP server or the `vox` shell command. Everything that reads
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
import type { ServerResponse } from "node:http";
import { z } from "zod";
import { sayShape, type SayOutcome } from "@agtvox/contracts";
import { readPackageIdentity } from "../package-version.js";
import { isBridgeOrigin, sendJson, type RequestContext, type Router } from "./router.js";
import type { ClaudeEvent } from "../claude/events.js";

/** Thrown when a call cannot start because voice is unavailable by configuration (e.g. no API key). */
export class VoiceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceUnavailableError";
  }
}

/** A `say` tool call: the text to speak and the Claude Code session asking (null: unknown). */
export type SayCall = Extract<ClaudeEvent, { kind: "say" }>;

/** Everything the API needs from the rest of the server. */
export interface ApiDeps {
  /**
   * Takes a `say` call from Claude's tool (MCP server or shell command) and reports what became
   * of it; the outcome is the tool's answer, so the caller learns when it was not spoken.
   */
  readonly say: (call: SayCall) => SayOutcome;
  /** Observes attributable validation refusals for display without changing the error result. */
  readonly onSayRefused?: (call: SayCall) => void;
}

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

/**
 * Reads and validates the body; on failure observes readable raw input if requested, sends the
 * existing 400 response and returns `ok: false`. Invalid JSON has no attributable raw fields.
 */
export async function parseBody<S extends z.ZodType>(
  schema: S,
  res: ServerResponse,
  ctx: RequestContext,
  read: (ctx: RequestContext) => Promise<unknown> = (c) => c.json(),
  onInvalid?: (raw: unknown) => void,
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
    onInvalid?.(raw);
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
  handler: (res: ServerResponse, ctx: RequestContext) => Promise<void>,
): void {
  router.on("POST", path, async (req, res, ctx) => {
    if (!isBridgeOrigin(req.headers.origin, req.socket.localPort ?? 0)) {
      sendJson(res, 403, { error: "cross-origin requests are not allowed" });
      return;
    }
    await handler(res, ctx);
  });
}

/** Mounts the terminal side's `/api/*` routes (health and `say`); the surface routes mount themselves. */
export function registerApiRoutes(router: Router, deps: ApiDeps): void {
  router.on("GET", "/api/health", (_req, res) => {
    sendJson(res, 200, { ok: true, ...readPackageIdentity() });
  });

  registerLocalPost(router, "/api/tools/say", async (res, ctx) => {
    const parsed = await parseBody(sayRequestSchema, res, ctx, readToolCall, (raw) => {
      // A malformed payload has no text to display; readable fields permit a grounded refusal.
      const supplied = z.object({ text: z.string(), sessionId: sessionIdField }).safeParse(raw);
      if (supplied.success) deps.onSayRefused?.({ kind: "say", sessionId: supplied.data.sessionId ?? null, text: supplied.data.text });
    });
    if (!parsed.ok) return;
    const outcome = deps.say({ kind: "say", sessionId: parsed.value.sessionId ?? null, text: parsed.value.text });
    sendJson(res, 200, { ok: true, outcome });
  });
}
