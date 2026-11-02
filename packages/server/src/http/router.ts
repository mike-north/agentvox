/**
 * Minimal HTTP routing over `node:http`, shared by every HTTP surface of the server: the
 * companion page, hook endpoints, the MCP tool proxy and `/api/*`. It exists so each component
 * registers routes without owning the listener. Deliberately tiny: exact-path matching, JSON
 * helpers, and a static-file handler. No middleware chain.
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

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

export function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(body);
}

export class Router {
  readonly #routes = new Map<string, Handler>();
  #staticDir: string | null = null;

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
    return createServer((req, res) => {
      void this.#dispatch(req, res);
    });
  }

  async #dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = (req.method ?? "GET").toUpperCase();
    const handler = this.#routes.get(`${method} ${url.pathname}`);
    const ctx: RequestContext = {
      url,
      contentType: mediaType(req.headers["content-type"]),
      text: () => readBody(req),
      json: async () => {
        const raw = await readBody(req);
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

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}
