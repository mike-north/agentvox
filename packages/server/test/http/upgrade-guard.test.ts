/**
 * Tests for the router's guard on WebSocket upgrades. Browsers send no CORS preflight for a
 * WebSocket handshake, so any page the user has open, on any site, can ask to upgrade a
 * connection to the loopback bridge; the `Origin` the browser attaches is the only thing that
 * tells such a handshake from one the companion page made. Upgrades therefore pass the same
 * request-wide policies as every HTTP request, at the router's entry point and before any
 * upgrade handler runs: the loopback `Host` guard (DNS rebinding) and the cross-site `Origin`
 * guard. A refusal is answered with a raw `403`, the socket is closed, and the refusal is reported
 * once through the router's refusal log, like a refused request. Handshakes without an `Origin`
 * (non-browser clients) and from loopback pages reach the handler.
 *
 * The requests here are real HTTP/1.1 upgrade handshakes sent with `node:http` to a real
 * listener, because `fetch` cannot send `Upgrade` and derives `Host` from the URL.
 *
 * @see https://www.rfc-editor.org/rfc/rfc6455#section-4.1 (the client's opening handshake)
 * @see https://www.rfc-editor.org/rfc/rfc6455#section-10.2 (origin considerations)
 * @see https://fetch.spec.whatwg.org/#origin-header
 */
import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Router, type UpgradeHandler } from "../../src/http/router.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { listen, type RunningServer } from "./helpers.js";

/** The path the tests register an upgrade handler on. */
const SOCKET_PATH = "/socket";

/** How an upgrade handshake ended, as the client saw it. */
type HandshakeResult =
  | { readonly outcome: "switched" }
  | { readonly outcome: "refused"; readonly status: number; readonly connection: string | undefined; readonly body: string }
  | { readonly outcome: "dropped" };

/**
 * Sends a WebSocket opening handshake (RFC 6455 §4.1) to `path`. `host` replaces the `Host`
 * header's loopback default; `origin`, when given, is sent as `Origin`.
 */
function upgrade(baseUrl: string, path: string, headers: { host?: string; origin?: string } = {}): Promise<HandshakeResult> {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve) => {
    const req = request({
      hostname,
      port,
      path,
      method: "GET",
      setHost: false,
      headers: {
        host: headers.host ?? `127.0.0.1:${port}`,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...(headers.origin === undefined ? {} : { origin: headers.origin }),
      },
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve({ outcome: "switched" });
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        resolve({
          outcome: "refused",
          status: res.statusCode ?? 0,
          connection: res.headers.connection,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", () => {
      resolve({ outcome: "dropped" });
    });
    req.end();
  });
}

let server: RunningServer;
let events: EmitInput<EventKind>[];
let handled: string[];
let handler: UpgradeHandler;

beforeEach(async () => {
  events = [];
  handled = [];
  // Completes the handshake with a bare 101; the WebSocket protocol itself is not under test.
  handler = (req, socket) => {
    handled.push(req.url ?? "");
    socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  };
  const router = new Router({
    emit: (event) => {
      events.push(event);
    },
  });
  router.onUpgrade(SOCKET_PATH, (req, socket, head) => {
    handler(req, socket, head);
  });
  router.on("GET", "/ping", (_req, res) => {
    res.writeHead(204);
    res.end();
  });
  server = await listen(router);
});

afterEach(async () => {
  await server.close();
});

describe("WebSocket upgrades pass the Host and Origin guards before any handler", () => {
  it("refuses a cross-site Origin with 403, closes the connection, and never calls the handler", async () => {
    const result = await upgrade(server.baseUrl, SOCKET_PATH, { origin: "https://evil.example" });
    expect(result).toEqual({
      outcome: "refused",
      status: 403,
      connection: "close",
      body: JSON.stringify({ error: "cross-origin requests are not allowed" }),
    });
    expect(handled).toEqual([]);
  });

  it("refuses a non-loopback Host with 403 and never calls the handler", async () => {
    const result = await upgrade(server.baseUrl, SOCKET_PATH, { host: "evil.example:7331" });
    expect(result).toEqual({
      outcome: "refused",
      status: 403,
      connection: "close",
      body: JSON.stringify({ error: "host not allowed" }),
    });
    expect(handled).toEqual([]);
  });

  it("refuses the opaque Origin null of a sandboxed page, as for HTTP", async () => {
    const result = await upgrade(server.baseUrl, SOCKET_PATH, { origin: "null" });
    expect(result).toMatchObject({ outcome: "refused", status: 403 });
    expect(handled).toEqual([]);
  });

  it("passes the bridge's own origin to the handler", async () => {
    const result = await upgrade(server.baseUrl, SOCKET_PATH, { origin: server.baseUrl });
    expect(result).toEqual({ outcome: "switched" });
    expect(handled).toEqual([SOCKET_PATH]);
  });

  const port = (): number => Number(new URL(server.baseUrl).port);
  const FOREIGN_LOCAL_PAGES: readonly [string, () => string][] = [
    ["a dev server on localhost:3000", () => "http://localhost:3000"],
    ["a page on 127.0.0.1 at another port", () => `http://127.0.0.1:${String(port() + 1)}`],
    ["a localhost page at the bridge's own port number", () => `http://localhost:${String(port())}`],
    ["an https page at the bridge's own port number", () => `https://127.0.0.1:${String(port())}`],
  ];
  for (const [label, origin] of FOREIGN_LOCAL_PAGES) {
    it(`refuses an upgrade from ${label} with 403 and never calls the handler`, async () => {
      const result = await upgrade(server.baseUrl, SOCKET_PATH, { origin: origin() });
      expect(result).toMatchObject({ outcome: "refused", status: 403, connection: "close" });
      expect(handled).toEqual([]);
    });
  }

  for (const host of ["localhost", "[::1]"]) {
    it(`refuses an upgrade whose Host is ${host}`, async () => {
      const result = await upgrade(server.baseUrl, SOCKET_PATH, { host: `${host}:${String(port())}` });
      expect(result).toMatchObject({ outcome: "refused", status: 403 });
      expect(handled).toEqual([]);
    });
  }

  it("passes a handshake with no Origin (a non-browser client) to the handler", async () => {
    const result = await upgrade(server.baseUrl, SOCKET_PATH);
    expect(result).toEqual({ outcome: "switched" });
    expect(handled).toEqual([SOCKET_PATH]);
  });

  it("answers an upgrade to an unregistered path with 404", async () => {
    const result = await upgrade(server.baseUrl, "/elsewhere");
    expect(result).toMatchObject({ outcome: "refused", status: 404, connection: "close" });
    expect(handled).toEqual([]);
  });

  it("matches the path without its query string", async () => {
    const result = await upgrade(server.baseUrl, `${SOCKET_PATH}?surface=p1`);
    expect(result).toEqual({ outcome: "switched" });
    expect(handled).toEqual([`${SOCKET_PATH}?surface=p1`]);
  });
});

describe("a refused upgrade is reported through the router's refusal log", () => {
  it("logs a cross-site Origin once, naming the path and the origin", async () => {
    await upgrade(server.baseUrl, SOCKET_PATH, { origin: "https://evil.example" });
    expect(events).toEqual([
      {
        level: "warn",
        src: "bridge",
        kind: "http.refused",
        msg: 'refused GET /socket: cross-site Origin "https://evil.example"',
        data: { method: "GET", path: "/socket", reason: "origin" },
      },
    ]);
  });

  it("logs a non-loopback Host once, naming the path and the host", async () => {
    await upgrade(server.baseUrl, SOCKET_PATH, { host: "evil.example:7331" });
    expect(events).toEqual([
      {
        level: "warn",
        src: "bridge",
        kind: "http.refused",
        msg: 'refused GET /socket: Host "evil.example:7331" is not a loopback name',
        data: { method: "GET", path: "/socket", reason: "host" },
      },
    ]);
  });

  it("logs nothing for an upgrade it accepts", async () => {
    await upgrade(server.baseUrl, SOCKET_PATH, { origin: server.baseUrl });
    expect(events).toEqual([]);
  });
});

describe("a failing upgrade handler", () => {
  it("drops that connection and leaves the bridge answering", async () => {
    handler = () => {
      throw new Error("handler broke");
    };
    const result = await upgrade(server.baseUrl, SOCKET_PATH);
    expect(result).toEqual({ outcome: "dropped" });
    const res = await fetch(`${server.baseUrl}/ping`);
    expect(res.status).toBe(204);
  });
});
