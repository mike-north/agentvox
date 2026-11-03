/**
 * The server's JSON API under `/api/*`: health and state for the companion page and the
 * `/voice` command, voice-session creation (SDP exchange), session (re)binding, and the
 * `say` tool endpoint that Claude reaches through the stdio MCP server or the
 * `vox` shell command, and minting the disposable remote link a phone uses to
 * join a call through the S3 mailbox.
 *
 * This module is transport glue only. It validates requests at the trust boundary and hands
 * typed values to injected dependencies; it owns no session or delegation state.
 *
 * Requests that carry a browser `Origin` header from anywhere other than localhost are
 * rejected, so a web page on another site cannot drive the local bridge (CSRF / DNS rebinding).
 * Non-browser callers (curl, the MCP server) send no `Origin` and are unaffected. That check
 * matters most for the tool endpoints, which also take form-encoded bodies: a browser may send a
 * form post to another site without a CORS preflight, so the `Origin` check is what stops it.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { ClaudeEvent, ServerStatus, VoiceCallRequest } from "../core/contracts.js";
import { userNameSchema } from "../core/user-name.js";
import { sayShape, type SayOutcome } from "../mcp/tool-schemas.js";
import { MailboxBusyError, type MintedLink } from "../mailbox/mailbox.js";
import { readPackageVersion } from "../package-version.js";
import { sendJson, type RequestContext, type Router } from "./router.js";

/** Thrown by `createVoiceSession` when voice is unavailable by configuration (e.g. no API key). */
export class VoiceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceUnavailableError";
  }
}

/** Route the page or the terminal's bar posts to hang up the live call. */
export const VOICE_END_PATH = "/api/voice/end";
/** Route the terminal's band and the laptop page post the call's mute state `{ muted }` to. */
export const VOICE_MUTE_PATH = "/api/voice/mute";
/**
 * Route that raises the browser tab already showing the page (the bar's "Open page", the start
 * command, a duplicate tab's "Go to that tab"); local only, since only this machine's browser
 * can be asked.
 */
export const PAGE_FOCUS_PATH = "/api/page/focus";

const muteRequestSchema = z.object({ muted: z.boolean() });
/**
 * A page hanging up names itself so a stale page's unload (a reload, say) cannot end the call a
 * newer page has since started; the terminal's bar omits it and ends whatever call is live.
 */
const voiceEndRequestSchema = z.object({ clientId: z.string().min(1).max(128).optional() });

/** Route the page posts to when the user ends the conversation (not merely hangs up). */
export const CONVERSATION_END_PATH = "/api/conversation/end";

/**
 * Route the local page posts to for a fresh disposable remote link (a presigned S3 page plus the
 * sealing key in its fragment). Local only: minting hands out a way into the call. The body may
 * name the page's user (`{ user }`), so a phone answering the link addresses the same person.
 */
export const MAILBOX_LINK_PATH = "/api/mailbox/link";

/** Body of a mint request: the page's own user name, when its URL carries one. */
const mailboxLinkRequestSchema = z.object({ user: userNameSchema.optional() });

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
  /**
   * Starts the call a page asked for, exchanging its SDP offer for an answer. Throw
   * {@link VoiceUnavailableError} when voice cannot be started by configuration; any other error
   * is reported as an upstream failure.
   */
  readonly createVoiceSession: (call: VoiceCallRequest) => Promise<{ sdpAnswer: string; sessionId: string }>;
  readonly getStatus: () => ServerStatus;
  /**
   * Takes a `say` call from Claude's tool (MCP server or shell command) and reports what became
   * of it; the outcome is the tool's answer, so the caller learns when it was not spoken.
   */
  readonly say: (call: SayCall) => SayOutcome;
  readonly bind: (request: BindRequest) => Promise<ServerStatus>;
  /**
   * The user pressed "End conversation": forget the retained transcript so nothing said so far
   * is carried into the next voice session. A plain hang-up never calls this.
   */
  readonly endConversation: () => void;
  /**
   * Ends the live voice call from the terminal side (the prompt's status bar): closes the
   * GPT-Live session and tells the page the call is over. Resolves whether a call was up.
   */
  readonly endVoice: (clientId: string | null) => Promise<boolean>;
  /**
   * Sets the call's mute state, from the terminal's band or the laptop page's own Mute button;
   * false when no call is up.
   */
  readonly setMuted: (muted: boolean) => boolean;
  /** Raises the tab showing the page; resolves whether a browser confirmed it did. */
  readonly focusPage: () => Promise<boolean>;
  /**
   * Mints a disposable remote link for the call's user `userName` (null: no name), replacing any
   * pending one; null when remote links are not configured. Rejects with
   * {@link MailboxBusyError} while a phone holds the call.
   */
  readonly mintMailboxLink: ((userName: string | null) => Promise<MintedLink>) | null;
}

/**
 * The SDP offer is forwarded byte-for-byte: SDP lines end in CRLF and the final line's CRLF is
 * significant, so the value must never be trimmed (OpenAI answers "failed to unmarshal SDP: EOF"
 * when it is).
 */
const sessionRequestSchema = z.object({
  sdp: z.string().refine((value) => value.trim().length > 0, "sdp must not be empty"),
  /** Identity of the page making the call (its event-stream `client`); older pages omit it. */
  clientId: z.string().min(1).max(128).optional(),
  /** What the voice agent calls the user on this call, from the page's `?user=`; omitted when none. */
  user: userNameSchema.optional(),
});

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

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** True when the request has no browser `Origin`, or the origin is a localhost page. */
function isLocalOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return LOCAL_HOSTNAMES.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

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

/** Outcome of a session exchange, as HTTP status plus JSON body. */
export interface ApiResult {
  readonly status: number;
  readonly body: unknown;
}

/**
 * Validates a `POST /api/session` body and performs the SDP exchange. Returns the response as a
 * value rather than writing it, so the status mapping is testable without a socket.
 */
export async function handleSessionRequest(deps: Pick<ApiDeps, "createVoiceSession">, raw: unknown): Promise<ApiResult> {
  const result = sessionRequestSchema.safeParse(raw);
  if (!result.success) {
    return {
      status: 400,
      body: { error: result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") },
    };
  }
  try {
    const { sdpAnswer, sessionId } = await deps.createVoiceSession({
      sdpOffer: result.data.sdp,
      clientId: result.data.clientId ?? null,
      userName: result.data.user ?? null,
    });
    return { status: 200, body: { sdp: sdpAnswer, sessionId } };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof VoiceUnavailableError) {
      return { status: 503, body: { error: `voice is unavailable: ${message}` } };
    }
    return { status: 502, body: { error: `could not create the voice session: ${message}` } };
  }
}

/**
 * Mints a remote link through `mint` for the user named in the request body `raw` (an empty body
 * names nobody), mapping an invalid body, "not configured" and "a phone holds the call" to
 * 400 / 503 / 409.
 */
async function handleMailboxLinkRequest(mint: ApiDeps["mintMailboxLink"], raw: unknown): Promise<ApiResult> {
  const request = mailboxLinkRequestSchema.safeParse(raw ?? {});
  if (!request.success) {
    return {
      status: 400,
      body: { error: request.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") },
    };
  }
  if (mint === null) return { status: 503, body: { error: "remote links are not configured" } };
  try {
    const { id, link, expiresAt } = await mint(request.data.user ?? null);
    return { status: 200, body: { id, link, expiresAt } };
  } catch (err) {
    if (err instanceof MailboxBusyError) return { status: 409, body: { error: "a phone already holds the call" } };
    return { status: 500, body: { error: err instanceof Error ? err.message : String(err) } };
  }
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
    if (!isLocalOrigin(req)) {
      sendJson(res, 403, { error: "cross-origin requests are not allowed" });
      return;
    }
    await handler(res, ctx);
  });
}

/** Mounts all `/api/*` routes except the event stream (see `UiStream`). */
export function registerApiRoutes(router: Router, deps: ApiDeps): void {
  router.on("GET", "/api/health", (_req, res) => {
    sendJson(res, 200, { ok: true, version: readPackageVersion() });
  });

  router.on("GET", "/api/state", (_req, res) => {
    sendJson(res, 200, deps.getStatus());
  });

  registerLocalPost(router, "/api/session", async (res, ctx) => {
    let raw: unknown;
    try {
      raw = await ctx.json();
    } catch {
      sendJson(res, 400, { error: "request body is not valid JSON" });
      return;
    }
    const result = await handleSessionRequest(deps, raw);
    sendJson(res, result.status, result.body);
  });

  registerLocalPost(router, CONVERSATION_END_PATH, (res) => {
    deps.endConversation();
    sendJson(res, 200, { ok: true });
    return Promise.resolve();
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

  registerLocalPost(router, MAILBOX_LINK_PATH, async (res, ctx) => {
    let raw: unknown;
    try {
      raw = await ctx.json();
    } catch {
      sendJson(res, 400, { error: "request body is not valid JSON" });
      return;
    }
    const result = await handleMailboxLinkRequest(deps.mintMailboxLink, raw);
    sendJson(res, result.status, result.body);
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
