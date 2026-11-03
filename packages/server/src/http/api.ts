/**
 * The server's JSON API under `/api/*` for the terminal side: health and state for the band and
 * the `/voice` command, the band's call controls (hang up, mute, bring the page forward), session
 * (re)binding, and the `say` tool endpoint that Claude reaches through the stdio MCP server or the
 * `vox` shell command. Surfaces (the companion page, the phone) do not use these routes: they hold
 * the surface contract's WebSocket at `/api/surface` (see `surface-socket.ts`).
 *
 * This module is transport glue only. It validates requests at the trust boundary and hands
 * typed values to injected dependencies; it owns no session or delegation state.
 *
 * Requests that carry a browser `Origin` header from anywhere other than localhost are
 * rejected, so a web page on another site cannot drive the local bridge (CSRF / DNS rebinding).
 * The router applies that check to every request at its entry point (see `router.ts`);
 * {@link registerLocalPost} repeats it per route so a route tested on its own, or mounted on
 * another router one day, still refuses. Non-browser callers (curl, the MCP server) send no
 * `Origin` and are unaffected. The check matters most for the tool endpoints, which also take
 * form-encoded bodies: a browser may send a form post to another site without a CORS preflight,
 * so the `Origin` check is what stops it.
 */
import type { ServerResponse } from "node:http";
import { z } from "zod";
import { sayShape, type SayOutcome, type ServerStatus } from "@agtvox/contracts";
import { readPackageVersion } from "../package-version.js";
import { isLocalOrigin, sendJson, type RequestContext, type Router } from "./router.js";
import type { ClaudeEvent } from "../claude/events.js";

/** Thrown when a call cannot start because voice is unavailable by configuration (e.g. no API key). */
export class VoiceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceUnavailableError";
  }
}

/** Route the terminal's band posts to hang up the live call. */
export const VOICE_END_PATH = "/api/voice/end";
/** Route the terminal's band posts the call's mute state `{ muted }` to. */
export const VOICE_MUTE_PATH = "/api/voice/mute";
/**
 * Route that raises the browser tab already showing the page (the band's "Open page", the start
 * command); local only, since only this machine's browser can be asked.
 */
export const PAGE_FOCUS_PATH = "/api/page/focus";

const muteRequestSchema = z.object({ muted: z.boolean() });
/**
 * A page hanging up names itself so a stale page's unload (a reload, say) cannot end the call a
 * newer page has since started; the terminal's bar omits it and ends whatever call is live.
 */
const voiceEndRequestSchema = z.object({ clientId: z.string().min(1).max(128).optional() });

/** A `say` tool call: the text to speak and the Claude Code session asking (null: unknown). */
export type SayCall = Extract<ClaudeEvent, { kind: "say" }>;

/** Target the server should (re)bind to, as posted by the `/voice` command. */
export interface BindRequest {
  readonly socketPath: string;
  readonly token: string | null;
  readonly sessionId: string | null;
  readonly cwd: string | null;
}

/** Everything the API needs from the rest of the server. */
export interface ApiDeps {
  readonly getStatus: () => ServerStatus;
  /**
   * Takes a `say` call from Claude's tool (MCP server or shell command) and reports what became
   * of it; the outcome is the tool's answer, so the caller learns when it was not spoken.
   */
  readonly say: (call: SayCall) => SayOutcome;
  readonly bind: (request: BindRequest) => Promise<ServerStatus>;
  /**
   * Ends the live voice call from the terminal side (the prompt's status bar): closes the
   * GPT-Live session and tells the page the call is over. Resolves whether a call was up.
   */
  readonly endVoice: (clientId: string | null) => Promise<boolean>;
  /**
   * Sets the call's mute state from the terminal's band; false when no call is up.
   */
  readonly setMuted: (muted: boolean) => boolean;
  /** Raises the tab showing the page; resolves whether a browser confirmed it did. */
  readonly focusPage: () => Promise<boolean>;
}

/** Empty strings from shell scripts (unset env vars) are treated as "not provided". */
const optionalString = z
  .string()
  .nullish()
  .transform((v) => (v === undefined || v === null || v.trim() === "" ? null : v));

const bindRequestSchema = z.object({
  socketPath: z.string().trim().min(1),
  token: optionalString,
  sessionId: optionalString,
  cwd: optionalString,
});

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
 * Registers a POST route that first rejects non-local browser origins. Shared with the other
 * `/api/*` route modules so every state-changing route gets the same guard.
 */
export function registerLocalPost(
  router: Router,
  path: string,
  handler: (res: ServerResponse, ctx: RequestContext) => Promise<void>,
): void {
  router.on("POST", path, async (req, res, ctx) => {
    if (!isLocalOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: "cross-origin requests are not allowed" });
      return;
    }
    await handler(res, ctx);
  });
}

/** Mounts the terminal side's `/api/*` routes; the surface routes mount themselves. */
export function registerApiRoutes(router: Router, deps: ApiDeps): void {
  router.on("GET", "/api/health", (_req, res) => {
    sendJson(res, 200, { ok: true, version: readPackageVersion() });
  });

  router.on("GET", "/api/state", (_req, res) => {
    sendJson(res, 200, deps.getStatus());
  });

  registerLocalPost(router, VOICE_END_PATH, async (res, ctx) => {
    // The terminal's bar posts an empty body; a page posts `{ clientId }`.
    let raw: unknown = {};
    try {
      raw = (await ctx.json()) ?? {};
    } catch {
      raw = {};
    }
    const parsed = voiceEndRequestSchema.safeParse(raw);
    if (!parsed.success) {
      sendJson(res, 400, { error: "clientId must be a non-empty string" });
      return;
    }
    const wasLive = await deps.endVoice(parsed.data.clientId ?? null);
    sendJson(res, 200, { ok: true, wasLive });
  });

  registerLocalPost(router, VOICE_MUTE_PATH, async (res, ctx) => {
    const parsed = await parseBody(muteRequestSchema, res, ctx);
    if (!parsed.ok) return;
    sendJson(res, 200, { ok: true, wasLive: deps.setMuted(parsed.value.muted) });
  });

  registerLocalPost(router, PAGE_FOCUS_PATH, async (res) => {
    sendJson(res, 200, { ok: true, focused: await deps.focusPage() });
  });

  registerLocalPost(router, "/api/bind", async (res, ctx) => {
    const parsed = await parseBody(bindRequestSchema, res, ctx);
    if (!parsed.ok) return;
    try {
      sendJson(res, 200, await deps.bind(parsed.value));
    } catch (err) {
      sendJson(res, 422, { error: `could not bind to the session: ${err instanceof Error ? err.message : String(err)}` });
    }
  });

  registerLocalPost(router, "/api/tools/say", async (res, ctx) => {
    const parsed = await parseBody(sayRequestSchema, res, ctx, readToolCall);
    if (!parsed.ok) return;
    const outcome = deps.say({ kind: "say", sessionId: parsed.value.sessionId ?? null, text: parsed.value.text });
    sendJson(res, 200, { ok: true, outcome });
  });
}
