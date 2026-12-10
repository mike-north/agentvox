/**
 * The session's request and reply-token handoffs are available only to a terminal caller with
 * access to the bridge's private socket. Exercise both listeners through the real router.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-09-local-trust.md
 */
import { mkdtemp } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { registerApiRoutes } from "../../src/http/api.js";
import { registerBridgeRoutes } from "../../src/http/bridge-api.js";
import { registerContextRoutes } from "../../src/http/context-api.js";
import {
  REQUEST_DELIVERED_PATH,
  REQUEST_DROPPED_PATH,
  registerRequestRoutes,
} from "../../src/http/requests-api.js";
import { postToBridge } from "../../e2e/scenarios/rebind-last-request.js";
import { Router } from "../../src/http/router.js";
import { listen, listenPrivately } from "./helpers.js";

/** Posts a session id over a socket without exposing the handoff to the TCP listener. */
function postSocket(socketPath: string, path: string, body: object = { sessionId: "session" }): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" } }, (res) => {
      res.resume();
      res.on("end", () => { resolve(res.statusCode ?? 0); });
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

it.each(["/api/reply-token", "/api/requests/claim"])("serves %s only on the private socket", async (path) => {
  const home = await mkdtemp(join(tmpdir(), "vox-terminal-routes-"));
  const router = new Router();
  registerApiRoutes(router, { ready: () => Promise.resolve({ outcome: "unknown-session" as const, message: "not under test" }), run: "test", say: () => "no-live-call", replyToken: () => ({ token: null, handoff: null }) });
  registerRequestRoutes(router, { claim: () => null, delivered: () => true, dropped: () => true });
  const tcp = await listen(router);
  const socket = await listenPrivately(router, home, Number(new URL(tcp.baseUrl).port));
  try {
    const response = await fetch(`${tcp.baseUrl}${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "session" }),
    });
    expect(response.status).toBe(404);
    expect(await postSocket(socket.path, path)).toBe(200);
  } finally {
    await socket.close();
    await tcp.close();
  }
});

it("does not let a TCP peer falsify request lifecycle reports", async () => {
  const home = await mkdtemp(join(tmpdir(), "vox-request-reports-"));
  const router = new Router();
  const reports: string[] = [];
  registerRequestRoutes(router, {
    claim: () => null,
    delivered: ({ requestId }) => {
      reports.push(`delivered:${requestId}`);
      return true;
    },
    dropped: ({ requestId }) => {
      reports.push(`dropped:${requestId}`);
      return true;
    },
  });
  const tcp = await listen(router);
  const socket = await listenPrivately(router, home, Number(new URL(tcp.baseUrl).port));
  const delivered = { sessionId: "session", requestId: "request-delivered" };
  const dropped = { sessionId: "session", requestId: "request-dropped", reason: "session refused it" };
  try {
    expect((await fetch(`${tcp.baseUrl}${REQUEST_DELIVERED_PATH}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(delivered),
    })).status).toBe(404);
    expect((await fetch(`${tcp.baseUrl}${REQUEST_DROPPED_PATH}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(dropped),
    })).status).toBe(404);
    expect(reports).toEqual([]);

    expect(await postSocket(socket.path, REQUEST_DELIVERED_PATH, delivered)).toBe(200);
    expect(await postSocket(socket.path, REQUEST_DROPPED_PATH, dropped)).toBe(200);
    expect(reports).toEqual(["delivered:request-delivered", "dropped:request-dropped"]);
  } finally {
    await socket.close();
    await tcp.close();
  }
});

it.each([
  ["/api/context/claim", { sessionId: "session", compatible: true }],
  ["/api/context/receipt", { sessionId: "session", id: "row", stored: true }],
])("serves context route %s only on the private socket", async (path, body) => {
  const home = await mkdtemp(join(tmpdir(), "vox-context-routes-"));
  const router = new Router();
  registerContextRoutes(router, { claim: () => ({ id: "row", text: "private words" }), receipt: () => true, fallback: () => true });
  const tcp = await listen(router);
  const socket = await listenPrivately(router, home, Number(new URL(tcp.baseUrl).port));
  try {
    const response = await fetch(`${tcp.baseUrl}${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect(response.status).toBe(404);
    expect(await postSocket(socket.path, path, body)).toBe(200);
  } finally {
    await socket.close();
    await tcp.close();
  }
});

it("does not let a TCP peer stop the bridge", async () => {
  const home = await mkdtemp(join(tmpdir(), "vox-stop-route-"));
  const router = new Router();
  let stops = 0;
  registerBridgeRoutes(router, { stop: () => { stops += 1; return Promise.resolve({ ok: false, outcome: "call-not-idle", phase: "live", session: null }); }, exit: () => undefined });
  const tcp = await listen(router);
  const socket = await listenPrivately(router, home, 47998);
  try {
    const response = await fetch(`${tcp.baseUrl}/api/bridge/stop`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(404);
    expect(stops).toBe(0);
    // The socket request reaches the stop policy and is refused because a call is active.
    expect(await postSocket(socket.path, "/api/bridge/stop", {})).toBe(409);
    expect(stops).toBe(1);
  } finally {
    await socket.close();
    await tcp.close();
  }
});

it("lets the rebind scenario claim a request through the private listener", async () => {
  const home = await mkdtemp(join(tmpdir(), "vox-rebind-socket-"));
  const router = new Router();
  registerRequestRoutes(router, { claim: () => null, delivered: () => true, dropped: () => true });
  const tcp = await listen(router);
  const socket = await listenPrivately(router, home, Number(new URL(tcp.baseUrl).port));
  try {
    expect(await postToBridge(Number(new URL(tcp.baseUrl).port), socket.path, "/api/requests/claim", { sessionId: "session" })).toEqual({ request: null });
  } finally {
    await socket.close();
    await tcp.close();
  }
});
