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
 *    an unbounded upload.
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

/** Thrown while reading a body that exceeds the router's cap; the request is destroyed with it. */
export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`request body exceeds ${String(maxBytes)} bytes`);
    this.name = "BodyTooLargeError";
  }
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
}

export class Router {
  readonly #routes = new Map<string, Handler>();
  readonly #maxBodyBytes: number;
  #staticDir: string | null = null;

  constructor(options: RouterOptions = {}) {
    this.#maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  }

  /** Register an exact-path route. `method` is upper-case. */
  on(method: string, path: string, handler: Handler): this {
    this.#routes.set(`${method} ${path}`, handler);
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
    if (!isAllowedHost(req.headers.host)) {
      sendJson(res, 403, { error: "host not allowed" });
      return;
    }
    if (!isLocalOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: "cross-origin requests are not allowed" });
      return;
    }
    // A body that declares itself over the cap is refused before any handler runs; one that
    // does not declare its length is cut off by `readBody` the moment it passes the cap.
    const declaredLength = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLength) && declaredLength > this.#maxBodyBytes) {
      sendJson(res, 413, { error: "request body too large" });
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = (req.method ?? "GET").toUpperCase();
    const handler = this.#routes.get(`${method} ${url.pathname}`);
    const ctx: RequestContext = {
      url,
      contentType: mediaType(req.headers["content-type"]),
      text: () => readBody(req, this.#maxBodyBytes),
      json: async () => {
        const raw = await readBody(req, this.#maxBodyBytes);
        return raw.length === 0 ? undefined : (JSON.parse(raw) as unknown);
      },
    };
    try {
      if (handler) {
        await handler(req, res, ctx);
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

/** The media type of a `Content-Type` header, lower-cased and without parameters; null when absent or blank. */
function mediaType(header: string | undefined): string | null {
  const type = header?.split(";")[0]?.trim().toLowerCase() ?? "";
  return type === "" ? null : type;
}

/**
 * Buffers the request body as UTF-8, holding at most `maxBytes` of it: past the cap the request
 * is destroyed and the read rejects with {@link BodyTooLargeError}, so the connection drops
 * instead of the process growing.
 */
function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    req.on("data", (c: Buffer) => {
      received += c.byteLength;
      if (received > maxBytes) {
        req.destroy(new BodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}
