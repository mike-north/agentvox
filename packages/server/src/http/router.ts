/**
 * Minimal HTTP routing over `node:http`, shared by every HTTP surface of the server: the
 * companion page, hook endpoints, the MCP tool proxy and `/api/*`. It exists so each component
 * registers routes without owning the listener. Deliberately tiny: exact-path matching, JSON
 * helpers, and a static-file handler. No middleware chain; the request-wide policies are applied
 * at the single entry point so no route can omit them:
 *
 *  - the loopback {@link isAllowedHost} check (DNS rebinding),
 *  - the {@link isLocalOrigin} check, which refuses any request a browser page on another site
 *    sends (cross-site request forgery), whatever its method or body type,
 *  - the {@link MAX_BODY_BYTES} cap on request bodies, so no caller can make the bridge buffer
 *    an unbounded upload. The router receives every body itself, bounded, before the route's
 *    handler runs; a body over the cap is discarded as it arrives and answered by the route's
 *    {@link RouteOptions.onOversizedBody} policy (413 unless the route says otherwise), so no
 *    handler ever sees an oversized body or has to decide what to say about one.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

export type Handler = (req: IncomingMessage, res: ServerResponse, ctx: RequestContext) => Promise<void> | void;

export interface RequestContext {
  readonly url: URL;
  /** The body's media type from `Content-Type`, lower-cased and without parameters; null when absent. */
  readonly contentType: string | null;
  /** Reads and JSON-parses the request body (empty body → `undefined`). */
  readonly json: () => Promise<unknown>;
  readonly text: () => Promise<string>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/**
 * Host names the bridge answers to. It listens only on 127.0.0.1, so every legitimate client (the
 * companion page, Claude Code hooks, the MCP tool proxy, the CLI) addresses it by a loopback name.
 */
const ALLOWED_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Largest request body the bridge reads. Every legitimate body is small: hook payloads carry a
 * tool call's input and output (at most a few megabytes for a large file), a `say` is a sentence,
 * an SDP offer a few kilobytes. The cap exists so that a body nobody asked for, such as a
 * cross-site upload from a hostile page, cannot grow the process without bound.
 */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** Splits a `Host` value into its host part, dropping any `:port`; a bracketed IPv6 literal stays bracketed. */
const HOST_PORT = /^(\[[^\]]*\]|[^:[\]]*)(?::\d*)?$/;

/**
 * The DNS-rebinding guard: whether a request's `Host` header names a loopback host. A hostile web
 * page can point a name it controls at 127.0.0.1 and then reach the bridge as same-origin, reading
 * `/api/state` (which carries the pending remote link and its key) or the event stream. Its
 * requests still carry the hostile name in `Host`, so only exact loopback names, with any port
 * stripped, are accepted. A missing header is refused. This complements, not replaces, the
 * `Origin` check on state-changing routes in `api.ts`.
 */
export function isAllowedHost(host: string | undefined): boolean {
  if (host === undefined) return false;
  const match = HOST_PORT.exec(host);
  return match?.[1] !== undefined && ALLOWED_HOSTS.has(match[1]);
}

/**
 * The cross-site guard: whether a request's `Origin` header, when a browser sent one, names a
 * loopback page. A page on another site can post to the bridge without a CORS preflight (a form
 * post, or a `fetch` whose body is `text/plain`), and the browser then delivers the request
 * whether or not the page may read the answer; the `Origin` it attaches is what tells such a
 * request from one the companion page, a hook or the CLI made. Requests with no `Origin`
 * (Claude Code's hooks, curl, the MCP server, same-origin GETs) are unaffected. An `Origin` that
 * is not a URL, including the literal `null` of a sandboxed or opaque page, is refused.
 */
export function isLocalOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  try {
    return ALLOWED_HOSTS.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/**
 * Answers a request whose body exceeded the cap. By the time it runs the body has been discarded
 * (the stream drains without being kept), so it only decides what the client hears about it.
 */
export type OversizedBodyResponder = (res: ServerResponse) => void;

/** The default answer to an oversized body: the client sent too much and is told so. */
export function refuseOversizedBody(res: ServerResponse): void {
  sendJson(res, 413, { error: "request body too large" });
}

/** Per-route policies a route may set when it is registered with {@link Router.on}. */
export interface RouteOptions {
  /**
   * What to answer when the body exceeds the cap, instead of the default 413. Exists for the hook
   * endpoints, which must acknowledge whatever Claude Code sends: a hook that is answered with an
   * error blocks or alarms the session, while a hook event the bridge never saw is merely lost.
   */
  readonly onOversizedBody?: OversizedBodyResponder;
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

export function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(body);
}

/** Options for {@link Router}. */
export interface RouterOptions {
  /** Overrides {@link MAX_BODY_BYTES}; exists so tests need not upload megabytes. */
  readonly maxBodyBytes?: number;
  /**
   * Receives one line for each request a request-wide policy refused: a non-loopback `Host`, a
   * cross-site `Origin`, or a body over the cap answered with the default 413 (a route with its
   * own {@link RouteOptions.onOversizedBody} policy reports its own losses). Lines name the
   * method, path and what was refused, never any of the body.
   */
  readonly log?: (level: "warn", message: string) => void;
}

/** A registered route: its handler and the policies it set at registration. */
interface Route {
  readonly handler: Handler;
  readonly onOversizedBody: OversizedBodyResponder;
}

export class Router {
  readonly #routes = new Map<string, Route>();
  readonly #maxBodyBytes: number;
  readonly #log: (level: "warn", message: string) => void;
  #staticDir: string | null = null;

  constructor(options: RouterOptions = {}) {
    this.#maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
    this.#log = options.log ?? (() => undefined);
  }

  /** Register an exact-path route. `method` is upper-case. */
  on(method: string, path: string, handler: Handler, options: RouteOptions = {}): this {
    this.#routes.set(`${method} ${path}`, { handler, onOversizedBody: options.onOversizedBody ?? refuseOversizedBody });
    return this;
  }

  /** Serve files from `dir` for any GET not matched by a route; `/` maps to `index.html`. */
  serveStatic(dir: string): this {
    this.#staticDir = dir;
    return this;
  }

  /** Create a `node:http` server bound to this router. The caller decides where it listens. */
  createServer(): ReturnType<typeof createServer> {
    // Node would answer a Host-less request with its own bare 400; the Host guard in #dispatch
    // refuses it instead, so every rejected Host gets the same 403 body.
    return createServer({ requireHostHeader: false }, (req, res) => {
      void this.#dispatch(req, res);
    });
  }

  async #dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = (req.method ?? "GET").toUpperCase();
    if (!isAllowedHost(req.headers.host)) {
      this.#log("warn", `refused ${method} ${url.pathname}: Host ${quoteHeader(req.headers.host)} is not a loopback name`);
      sendJson(res, 403, { error: "host not allowed" });
      return;
    }
    if (!isLocalOrigin(req.headers.origin)) {
      this.#log("warn", `refused ${method} ${url.pathname}: cross-site Origin ${quoteHeader(req.headers.origin)}`);
      sendJson(res, 403, { error: "cross-origin requests are not allowed" });
      return;
    }
    const route = this.#routes.get(`${method} ${url.pathname}`);
    const received = await receiveBody(req, this.#maxBodyBytes);
    if (received.outcome === "too-large") {
      if (route === undefined || route.onOversizedBody === refuseOversizedBody) {
        this.#log(
          "warn",
          `refused ${method} ${url.pathname}: body over the ${String(this.#maxBodyBytes)}-byte cap (declared ${quoteHeader(req.headers["content-length"])} bytes), discarded unread`,
        );
      }
      (route?.onOversizedBody ?? refuseOversizedBody)(res);
      return;
    }
    if (received.outcome === "failed") {
      // The client went away mid-body; there is nobody left to answer.
      res.end();
      return;
    }
    const { body } = received;
    const ctx: RequestContext = {
      url,
      contentType: mediaType(req.headers["content-type"]),
      text: () => Promise.resolve(body),
      json: () =>
        new Promise((resolve) => {
          resolve(body.length === 0 ? undefined : (JSON.parse(body) as unknown));
        }),
    };
    try {
      if (route) {
        await route.handler(req, res, ctx);
        return;
      }
      if (method === "GET" && this.#staticDir) {
        await this.#serveFile(url.pathname, res);
        return;
      }
      sendText(res, 404, "not found");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) sendJson(res, 500, { error: message });
      else res.end();
    }
  }

  async #serveFile(pathname: string, res: ServerResponse): Promise<void> {
    const dir = this.#staticDir;
    if (dir === null) {
      sendText(res, 404, "not found");
      return;
    }
    const rel = normalize(pathname === "/" ? "/index.html" : pathname).replace(/^(\.\.[/\\])+/, "");
    const file = join(dir, rel);
    if (!file.startsWith(dir)) {
      sendText(res, 403, "forbidden");
      return;
    }
    try {
      const info = await stat(file);
      if (!info.isFile()) throw new Error("not a file");
      const body = await readFile(file);
      res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "content-length": body.byteLength });
      res.end(body);
    } catch {
      sendText(res, 404, "not found");
    }
  }
}

/**
 * A request header's value as a log line shows it: quoted, cut to a readable length, and "none"
 * when the header was absent.
 */
function quoteHeader(value: string | undefined): string {
  if (value === undefined) return "none";
  return JSON.stringify(value.length <= 120 ? value : `${value.slice(0, 119)}…`);
}

/** The media type of a `Content-Type` header, lower-cased and without parameters; null when absent or blank. */
function mediaType(header: string | undefined): string | null {
  const type = header?.split(";")[0]?.trim().toLowerCase() ?? "";
  return type === "" ? null : type;
}

/**
 * How receiving a request body ended: the whole body, or why none can be served. `too-large`
 * means the body exceeded the cap, whether it said so up front or was found out while arriving;
 * `failed` means the connection broke before the body was complete.
 */
type ReceivedBody = { outcome: "body"; body: string } | { outcome: "too-large" } | { outcome: "failed" };

/**
 * Receives the request body as UTF-8, keeping at most `maxBytes` of it. A body known to be over
 * the cap, from its declared length or from what has arrived so far, settles as `too-large`
 * without waiting for the rest: what was kept is dropped and the stream is left draining, so the
 * client can still be answered on an intact connection while the process holds none of the
 * upload.
 */
function receiveBody(req: IncomingMessage, maxBytes: number): Promise<ReceivedBody> {
  return new Promise((resolve) => {
    let chunks: Buffer[] | null = [];
    let received = 0;
    const discard = (outcome: "too-large" | "failed"): void => {
      chunks = null;
      resolve({ outcome });
    };
    const declaredLength = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) discard("too-large");
    req.on("data", (c: Buffer) => {
      if (chunks === null) return;
      received += c.byteLength;
      if (received > maxBytes) {
        discard("too-large");
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (chunks !== null) resolve({ outcome: "body", body: Buffer.concat(chunks).toString("utf8") });
    });
    req.on("error", () => {
      if (chunks !== null) discard("failed");
    });
  });
}
