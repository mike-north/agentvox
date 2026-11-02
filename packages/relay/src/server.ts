/**
 * The relay process: one HTTP listener that
 *
 *  - serves the companion page's static files (so a phone can load it over HTTPS),
 *  - accepts bridge WebSockets on `/bridge` and registers their session codes,
 *  - forwards page API calls (`POST /api/session`, `GET /api/state`) to the bridge that owns
 *    the code the page presented, and
 *  - streams bridge events to pages as server-sent events on `/api/events`.
 *
 * The relay holds no OpenAI credential and never sees audio: the SDP handshake and small UI
 * events are the only payloads that pass through it. TLS is the hosting platform's job.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { BridgeLink } from "./bridge-link.js";
import {
  EVENTS_PATH,
  FORWARDABLE_PATHS,
  RELAY_INFO_PATH,
  SESSION_CODE_HEADER,
  isBridgeToRelayMessage,
  type RelayToBridgeMessage,
} from "./protocol.js";
import { SessionRegistry } from "./registry.js";

export interface RelayServerOptions {
  /** Directory of the built companion page (`index.html`, `main.js`, ...). Null disables static serving. */
  readonly staticDir: string | null;
  /** Public origin pages are opened from, used to build the URL printed by the bridge. */
  readonly publicOrigin: string;
  /** Registration lifetime. */
  readonly sessionTtlMs: number;
  /** Per-forwarded-request timeout. */
  readonly requestTimeoutMs: number;
  /** Interval for WebSocket liveness pings and registry sweeps. */
  readonly heartbeatMs: number;
  /** Largest JSON body a page may post (the SDP offer is a few KB). */
  readonly maxBodyBytes: number;
  readonly log?: (line: string) => void;
}

export const DEFAULT_RELAY_OPTIONS: Omit<RelayServerOptions, "staticDir" | "publicOrigin"> = {
  sessionTtlMs: 8 * 60 * 60 * 1000,
  requestTimeoutMs: 15_000,
  heartbeatMs: 30_000,
  maxBodyBytes: 64 * 1024,
};

/** Path on the relay where bridges open their WebSocket. */
export const BRIDGE_WS_PATH = "/bridge";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export interface RelayServer {
  readonly http: Server;
  readonly registry: SessionRegistry<BridgeLink>;
  /** Start listening; resolves with the bound port. */
  listen(port: number, host?: string): Promise<number>;
  /** Closes the socket of the bridge owning `code` (it will reconnect); false when there is none. */
  dropBridge(code: string, reason?: string): boolean;
  close(): Promise<void>;
}

export function createRelayServer(options: RelayServerOptions): RelayServer {
  const log = options.log ?? (() => undefined);
  const registry = new SessionRegistry<BridgeLink>({ ttlMs: options.sessionTtlMs });
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<WebSocket>();
  /** Socket behind each registered link, so expiry can close the connection, not just the link. */
  const socketOfLink = new Map<BridgeLink, WebSocket>();

  const http = createServer((req, res) => {
    void handleHttp(req, res).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) sendJson(res, 500, { error: message });
      else res.end();
    });
  });

  http.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://relay");
    if (url.pathname !== BRIDGE_WS_PATH) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      attachBridge(ws);
    });
  });

  function attachBridge(ws: WebSocket): void {
    sockets.add(ws);
    let alive = true;
    let link: BridgeLink | null = null;
    let code: string | null = null;
    const send = (message: RelayToBridgeMessage): void => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
    };
    ws.on("pong", () => {
      alive = true;
    });
    ws.on("message", (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToString(data));
      } catch {
        send({ type: "rejected", reason: "malformed frame" });
        ws.close(1003, "malformed frame");
        return;
      }
      if (!isBridgeToRelayMessage(parsed)) {
        send({ type: "rejected", reason: "unknown frame" });
        ws.close(1003, "unknown frame");
        return;
      }
      if (link === null) {
        if (parsed.type !== "hello") {
          send({ type: "rejected", reason: "expected hello" });
          ws.close(1002, "expected hello");
          return;
        }
        const candidate = new BridgeLink({ send, requestTimeoutMs: options.requestTimeoutMs });
        const result = registry.register(parsed.code, candidate);
        if (!result.ok) {
          send({ type: "rejected", reason: result.reason });
          ws.close(1008, result.reason);
          return;
        }
        link = candidate;
        code = result.registration.code;
        socketOfLink.set(link, ws);
        log(`bridge registered ${code}`);
        send({
          type: "welcome",
          code,
          expiresAt: new Date(result.registration.expiresAt).toISOString(),
          pageUrl: `${options.publicOrigin}/?code=${code}`,
        });
        return;
      }
      link.receive(parsed);
    });
    ws.on("close", () => {
      sockets.delete(ws);
      if (link && code !== null) {
        registry.unregister(code, link);
        socketOfLink.delete(link);
        link.close();
        log(`bridge left ${code}`);
      }
    });
    ws.on("error", () => { ws.terminate(); });
    const heartbeat = setInterval(() => {
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      ws.ping();
    }, options.heartbeatMs);
    ws.once("close", () => { clearInterval(heartbeat); });
  }

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://relay");
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "GET" && url.pathname === RELAY_INFO_PATH) {
      sendJson(res, 200, { relay: true, bridgePath: BRIDGE_WS_PATH });
      return;
    }
    if (method === "GET" && url.pathname === "/healthz") {
      sendJson(res, 200, { ok: true, sessions: registry.size });
      return;
    }
    if (method === "GET" && url.pathname === EVENTS_PATH) {
      serveEvents(url, res);
      return;
    }
    if ((method === "GET" || method === "POST") && FORWARDABLE_PATHS.has(url.pathname)) {
      await forward(method, url.pathname, req, res);
      return;
    }
    if (method === "GET" && options.staticDir !== null) {
      await serveFile(options.staticDir, url.pathname, res);
      return;
    }
    sendJson(res, 404, { error: "not found" });
  }

  function linkFor(code: string | null | undefined, res: ServerResponse): BridgeLink | null {
    if (!code) {
      sendJson(res, 401, { error: "session code required" });
      return null;
    }
    const reg = registry.lookup(code);
    if (!reg) {
      sendJson(res, 404, { error: "no bridge for that session code" });
      return null;
    }
    return reg.link;
  }

  async function forward(method: "GET" | "POST", path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const header = req.headers[SESSION_CODE_HEADER];
    const link = linkFor(Array.isArray(header) ? header[0] : header, res);
    if (!link) return;
    let body: unknown;
    if (method === "POST") {
      const raw = await readBody(req, options.maxBodyBytes);
      if (raw === null) {
        sendJson(res, 413, { error: "body too large" });
        return;
      }
      try {
        body = raw.length === 0 ? undefined : (JSON.parse(raw) as unknown);
      } catch {
        sendJson(res, 400, { error: "body must be JSON" });
        return;
      }
    }
    const result = await link.forward(method, path, body);
    sendJson(res, result.status, result.body);
  }

  function serveEvents(url: URL, res: ServerResponse): void {
    const link = linkFor(url.searchParams.get("code"), res);
    if (!link) return;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(": connected\n\n");
    const unsubscribe = link.subscribe((event) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    });
    // Same shape as the bridge's own heartbeat event so the page judges stream health the same
    // way in both modes. It attests relay <-> page only; bridge <-> relay health is in `status`.
    const keepAlive = setInterval(
      () => res.write(`data: ${JSON.stringify({ kind: "heartbeat", at: Date.now(), everyMs: options.heartbeatMs })}\n\n`),
      options.heartbeatMs,
    );
    res.on("close", () => {
      clearInterval(keepAlive);
      unsubscribe();
    });
  }

  function dropLink(link: BridgeLink, reason: string): void {
    const ws = socketOfLink.get(link);
    socketOfLink.delete(link);
    link.close();
    ws?.close(1008, reason);
  }

  const sweeper = setInterval(() => {
    for (const link of registry.sweep()) dropLink(link, "session expired");
  }, options.heartbeatMs);
  sweeper.unref();

  return {
    http,
    registry,
    dropBridge: (code, reason = "dropped by relay") => {
      const reg = registry.lookup(code);
      if (!reg) return false;
      registry.unregister(reg.code, reg.link);
      dropLink(reg.link, reason);
      return true;
    },
    listen: (port, host = "0.0.0.0") =>
      new Promise((resolve, reject) => {
        http.once("error", reject);
        http.listen(port, host, () => {
          const address = http.address();
          resolve(typeof address === "object" && address !== null ? address.port : port);
        });
      }),
    close: () =>
      new Promise((resolve) => {
        clearInterval(sweeper);
        for (const ws of sockets) ws.terminate();
        wss.close();
        http.closeAllConnections();
        http.close(() => { resolve(); });
      }),
  };
}

function rawDataToString(data: WebSocket.RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body ?? null);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

/** Resolves null when the body exceeds `limit`. */
function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.byteLength;
      if (size > limit) {
        // Keep draining so the client sees the 413 instead of a reset socket.
        chunks.length = 0;
        resolve(null);
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => { resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", reject);
  });
}

async function serveFile(dir: string, pathname: string, res: ServerResponse): Promise<void> {
  const rel = normalize(pathname === "/" ? "/index.html" : pathname).replace(/^(\.\.[/\\])+/, "");
  const file = join(dir, rel);
  if (!file.startsWith(dir)) {
    sendJson(res, 403, { error: "forbidden" });
    return;
  }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
    const body = await readFile(file);
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "content-length": body.byteLength });
    res.end(body);
  } catch {
    sendJson(res, 404, { error: "not found" });
  }
}
