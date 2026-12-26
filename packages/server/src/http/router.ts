/**
 * Minimal HTTP routing over `node:http`, shared by every HTTP surface of the server: the
 * companion page, hook endpoints, the MCP tool proxy and `/api/*`. It exists so each component
 * registers routes without owning the listener. Deliberately tiny: exact-path matching, JSON
 * helpers, and a static-file handler. No middleware chain; the request-wide policies are applied
 * at the entry points so no route can omit them:
 *
 *  - the request target must be a parseable origin-form target; an invalid or unsupported target
 *    is answered with 400 before any route or upgrade handler runs,
 *  - the {@link isAllowedHost} check (DNS rebinding): the bridge answers only to `127.0.0.1`,
 *  - the {@link isBridgeOrigin} check, which refuses any request a browser page sends from an
 *    origin other than the bridge's own (cross-site request forgery), whatever its method or body
 *    type. A page on another localhost port is another origin, so a dev server the user runs is
 *    refused like any website,
 *  - both of those again on every WebSocket upgrade, before any {@link UpgradeHandler} runs.
 *    Browsers send no CORS preflight for a WebSocket handshake, so a page on any site can open
 *    one to the loopback bridge; the `Origin` it carries is the only thing that tells it apart
 *    from the companion page's. A refused upgrade gets a raw 403 and its socket is closed.
 *  - on the TCP port, where the owner supplies {@link RouterOptions.admitPeer}, a connection it does
 *    not admit is refused before anything it sent is read or served. The headers above say what a
 *    client claims; this is the one check that does not take the client's word,
 *  - on the private socket, any `Origin` at all is refused: no browser page can open a Unix socket,
 *    so a request there that names a page's origin was relayed from a browser by something else,
 *  - the {@link MAX_BODY_BYTES} cap on request bodies, so no caller can make the bridge buffer
 *    an unbounded upload. The router receives every body itself, bounded, before the route's
 *    handler runs; a body over the cap is discarded as it arrives and answered by the route's
 *    {@link RouteOptions.onOversizedBody} policy (413 unless the route says otherwise), so no
 *    handler ever sees an oversized body or has to decide what to say about one. The cap does not
 *    apply to upgrades: a WebSocket carries frames, which its own server bounds.
 *
 * Static HTML carries a framing policy so browsers display it only as a top-level document.
 * This keeps another page from disguising companion controls, including the one that creates a
 * phone link.
 *
 * One router serves every listener the bridge has: its TCP port and its private socket
 * ({@link Listener}). Each listener gets its own `node:http` server from {@link Router.createServer},
 * and every request's context names the listener it arrived on, so a policy can depend on the
 * transport without a second route table. Every route answers on both listeners.
 */
import { errorMessage } from "../util/error-message.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import type { EventSink } from "../observability/events.js";

export type Handler = (req: IncomingMessage, res: ServerResponse, ctx: RequestContext) => Promise<void> | void;

/**
 * Takes over a connection whose upgrade the router accepted: its `Host` is the bridge's loopback
 * name, its `Origin` is absent or the bridge's own, and its path is the one the handler was registered for. The
 * handler owns `socket` from then on, including answering the handshake (`head` is the first
 * bytes already read past the request head).
 */
export type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

/**
 * Where a request reached the bridge: `tcp`, its loopback port, which the companion page and any
 * local process can reach; or `socket`, its private Unix socket in a directory only the user can
 * enter, so a request there comes from a process running as the user.
 */
export type Listener = "tcp" | "socket";

export interface RequestContext {
  readonly url: URL;
  /** The listener this request arrived on. */
  readonly listener: Listener;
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
 * The one host name the bridge answers to. It listens only on 127.0.0.1, and every legitimate
 * client (the companion page and the browser tab that opens it, Claude Code hooks, the MCP tool
 * proxy, the CLI) addresses it by that literal address. `localhost` and `[::1]` are not accepted:
 * a page the user trusts as "localhost" must not be able to speak to the bridge as a peer.
 */
const BRIDGE_HOST = "127.0.0.1";

/**
 * The synthetic origin used only to resolve an origin-form request target into a {@link URL}.
 * Request routing depends on the path and query, never on this authority.
 */
const REQUEST_TARGET_BASE = "http://localhost";

/**
 * Parses the origin-form request target the bridge supports. Other request-target forms and
 * network-path references are outside the router's contract; parse failures are client errors,
 * not exceptions that may escape a server entry point.
 */
function parseRequestTarget(target: string | undefined): URL | null {
  const requestTarget = target ?? "/";
  if (!requestTarget.startsWith("/") || requestTarget.startsWith("//")) return null;
  try {
    const url = new URL(requestTarget, REQUEST_TARGET_BASE);
    return url.origin === REQUEST_TARGET_BASE ? url : null;
  } catch {
    return null;
  }
}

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
 * The DNS-rebinding guard: whether a request's `Host` header names the bridge's address. A hostile web
 * page can point a name it controls at 127.0.0.1 and then reach the bridge as same-origin, reading
 * `/api/surface/snapshot` or driving the surface routes. Its requests still carry the hostile name in `Host`,
 * so only the exact address {@link BRIDGE_HOST}, with any port stripped, is accepted. A missing header is refused. This complements, not replaces, the
 * router-wide {@link isBridgeOrigin} check.
 */
export function isAllowedHost(host: string | undefined): boolean {
  if (host === undefined) return false;
  const match = HOST_PORT.exec(host);
  return match?.[1] === BRIDGE_HOST;
}

/**
 * The cross-site guard: whether a request's `Origin` header, when a browser sent one, is the
 * bridge's own origin: `http://127.0.0.1:<port>`, compared exactly, where `port` is the port the
 * bridge actually listens on. A page on another site can post to the bridge without a CORS
 * preflight (a form post, or a `fetch` whose body is `text/plain`), and a page on another
 * localhost port (a dev server, a local tool's UI) can do the same and is no more trusted; the
 * `Origin` the browser attaches is what tells all of them from the companion page. Requests with
 * no `Origin` (Claude Code's hooks, curl, the MCP server, same-origin GETs) are unaffected. An
 * `Origin` that is not a URL, including the literal `null` of a sandboxed or opaque page, is
 * refused.
 */
export function isBridgeOrigin(origin: string | undefined, port: number): boolean {
  if (origin === undefined) return true;
  try {
    // `URL.origin` leaves a scheme's default port out, as browsers do when serializing `Origin`.
    return origin === new URL(`http://${BRIDGE_HOST}:${String(port)}`).origin;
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
   * Receives one `http.refused` event for each request a request-wide policy refused: a
   * non-loopback `Host`, a cross-site `Origin`, a peer it does not admit, or a body over the cap answered with the default
   * 413 (a route with its own {@link RouteOptions.onOversizedBody} policy reports its own
   * losses). Events name the method, path and what was refused, never any of the body.
   */
  readonly emit?: EventSink;
  /**
   * Whether the program holding the other end of a TCP connection may use the bridge at all, asked
   * once per connection. Absent, every loopback connection may. The private socket never asks: its
   * directory already keeps other users out.
   */
  readonly admitPeer?: (socket: Socket) => Promise<boolean>;
}

/** What a client the bridge cannot tie to its own user is told. */
const PEER_REFUSAL = { error: "this Agent Vox belongs to another user, or it could not check whose connection this is" };

/** A registered route: its handler and the policies it set at registration. */
interface Route {
  readonly handler: Handler;
  readonly onOversizedBody: OversizedBodyResponder;
}

export class Router {
  readonly #routes = new Map<string, Route>();
  readonly #upgrades = new Map<string, UpgradeHandler>();
  readonly #maxBodyBytes: number;
  readonly #emit: EventSink;
  readonly #admitPeer: RouterOptions["admitPeer"];
  /** The verdict on each open TCP connection, shared by the requests a kept-alive one carries. */
  readonly #admitted = new WeakMap<Socket, Promise<boolean>>();
  #staticDir: string | null = null;

  constructor(options: RouterOptions = {}) {
    this.#maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
    this.#emit = options.emit ?? (() => undefined);
    this.#admitPeer = options.admitPeer;
  }

  /** Register an exact-path route. `method` is upper-case. */
  on(method: string, path: string, handler: Handler, options: RouteOptions = {}): this {
    this.#routes.set(`${method} ${path}`, { handler, onOversizedBody: options.onOversizedBody ?? refuseOversizedBody });
    return this;
  }

  /**
   * Register the handler for upgrades (WebSocket handshakes) to an exact path, query string
   * ignored. Upgrades to any other path are answered 404.
   */
  onUpgrade(path: string, handler: UpgradeHandler): this {
    this.#upgrades.set(path, handler);
    return this;
  }

  /** Serve files from `dir` for any GET not matched by a route; `/` maps to `index.html`. */
  serveStatic(dir: string): this {
    this.#staticDir = dir;
    return this;
  }

  /**
   * Create a `node:http` server bound to this router for `listener`; the caller makes it listen
   * where that listener lives (the TCP port, or the socket path). Its requests carry `listener`
   * in their context and get that listener's guards.
   */
  createServer(listener: Listener): ReturnType<typeof createServer> {
    // Node would answer a Host-less request with its own bare 400; the Host guard in #dispatch
    // refuses it instead, so every rejected Host gets the same 403 body.
    const server = createServer({ requireHostHeader: false }, (req, res) => {
      void this.#dispatch(req, res, listener);
    });
    // Listening for upgrades at all is what makes every upgrade request, whatever its path,
    // arrive here rather than at #dispatch, so the guards below cover them too.
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.#upgrade(req, socket, head, listener);
    });
    return server;
  }

  /**
   * Applies the `Host` and `Origin` guards that every request and upgrade passes, logging a
   * refusal once. Returns what to tell the refused client, or null when the request may proceed.
   */
  #refusal(req: IncomingMessage, method: string, pathname: string, listener: Listener): { error: string } | null {
    if (!isAllowedHost(req.headers.host)) {
      this.#refused(method, pathname, "host", `Host ${quoteHeader(req.headers.host)} is not ${BRIDGE_HOST}`);
      return { error: "host not allowed" };
    }
    if (listener === "socket" && req.headers.origin !== undefined) {
      this.#refused(method, pathname, "origin", `Origin ${quoteHeader(req.headers.origin)} on the private socket`);
      return { error: "cross-origin requests are not allowed" };
    }
    // The port the client actually reached: the one the bridge listens on, whatever it was told to bind.
    if (listener === "tcp" && !isBridgeOrigin(req.headers.origin, req.socket.localPort ?? 0)) {
      this.#refused(method, pathname, "origin", `cross-site Origin ${quoteHeader(req.headers.origin)}`);
      return { error: "cross-origin requests are not allowed" };
    }
    return null;
  }

  /** Whether the connection `req` arrived on may use the bridge; a refusal is logged. */
  async #admits(req: IncomingMessage, method: string, pathname: string, listener: Listener): Promise<boolean> {
    if (listener === "socket" || this.#admitPeer === undefined) return true;
    let verdict = this.#admitted.get(req.socket);
    if (verdict === undefined) {
      verdict = this.#admitPeer(req.socket).catch(() => false);
      this.#admitted.set(req.socket, verdict);
    }
    if (await verdict) return true;
    this.#refused(method, pathname, "peer", "the connection is not known to be this user's");
    return false;
  }

  /** Records one refusal; `what` words what was refused, quoting at most a header. */
  #refused(method: string, path: string, reason: "host" | "origin" | "peer" | "body-too-large", what: string): void {
    this.#emit({
      level: "warn",
      src: "bridge",
      kind: "http.refused",
      msg: `refused ${method} ${path}: ${what}`,
      data: { method, path, reason },
    });
  }

  async #upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, listener: Listener): Promise<void> {
    // The socket is ours until a handler takes it; a client that resets it must not crash the process.
    socket.on("error", () => {
      socket.destroy();
    });
    const url = parseRequestTarget(req.url);
    if (url === null) {
      refuseUpgrade(socket, 400, "Bad Request", { error: "invalid request target" });
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();
    const refusal = this.#refusal(req, method, url.pathname, listener);
    if (refusal !== null) {
      refuseUpgrade(socket, 403, "Forbidden", refusal);
      return;
    }
    if (!(await this.#admits(req, method, url.pathname, listener))) {
      refuseUpgrade(socket, 403, "Forbidden", PEER_REFUSAL);
      return;
    }
    const handler = this.#upgrades.get(url.pathname);
    if (handler === undefined) {
      refuseUpgrade(socket, 404, "Not Found", { error: "not found" });
      return;
    }
    try {
      handler(req, socket, head);
    } catch {
      // The handler may already have written part of a handshake, so nothing safe is left to say.
      socket.destroy();
    }
  }

  async #dispatch(req: IncomingMessage, res: ServerResponse, listener: Listener): Promise<void> {
    const url = parseRequestTarget(req.url);
    if (url === null) {
      sendJson(res, 400, { error: "invalid request target" });
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();
    const refusal = this.#refusal(req, method, url.pathname, listener);
    if (refusal !== null) {
      sendJson(res, 403, refusal);
      return;
    }
    if (!(await this.#admits(req, method, url.pathname, listener))) {
      // The body is left unread, so the connection cannot carry another request.
      res.setHeader("connection", "close");
      sendJson(res, 403, PEER_REFUSAL);
      return;
    }
    const route = this.#routes.get(`${method} ${url.pathname}`);
    const received = await receiveBody(req, this.#maxBodyBytes);
    if (received.outcome === "too-large") {
      if (route === undefined || route.onOversizedBody === refuseOversizedBody) {
        this.#refused(
          method,
          url.pathname,
          "body-too-large",
          `body over the ${String(this.#maxBodyBytes)}-byte cap (declared ${quoteHeader(req.headers["content-length"])} bytes), discarded unread`,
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
      listener,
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
      const message = errorMessage(err);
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
      const extension = extname(file);
      if (extension === ".html") {
        res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
      }
      res.writeHead(200, { "content-type": MIME[extension] ?? "application/octet-stream", "content-length": body.byteLength });
      res.end(body);
    } catch {
      sendText(res, 404, "not found");
    }
  }
}

/**
 * Answers an upgrade the router will not hand to a handler with a plain HTTP/1.1 response, since
 * no `ServerResponse` exists for an upgrade, then closes the connection once it is written.
 */
function refuseUpgrade(socket: Duplex, status: number, reason: string, body: { error: string }): void {
  const payload = JSON.stringify(body);
  socket.once("finish", () => {
    socket.destroy();
  });
  socket.end(
    `HTTP/1.1 ${String(status)} ${reason}\r\n` +
      "Connection: close\r\n" +
      "Content-Type: application/json; charset=utf-8\r\n" +
      `Content-Length: ${String(Buffer.byteLength(payload))}\r\n` +
      "\r\n" +
      payload,
  );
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
