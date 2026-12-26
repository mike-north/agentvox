/**
 * Shared helpers for HTTP-level tests: start a {@link Router} on an ephemeral port, post JSON, and
 * start a call on an assembled bridge the way the companion page does.
 */
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { bridgeStateSchema } from "@agtvox/contracts";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import type { Router } from "../../src/http/router.js";
import { SURFACE_SNAPSHOT_PATH } from "../../src/http/surface-polling.js";
import { listenPrivately as bindPrivately, preparePrivateSocket } from "../../src/private-socket.js";

export interface RunningServer {
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}

/** Listens on 127.0.0.1 with an OS-assigned port. */
export async function listen(router: Router): Promise<RunningServer> {
  const server: Server = router.createServer("tcp");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** A router served on a private socket: where it is bound, and how to stop it (which removes the file). */
export interface RunningSocket {
  readonly path: string;
  readonly close: () => Promise<void>;
}

/**
 * Also serves `router` on the private socket a bridge on `port` would bind under `home`, through
 * the bridge's own checks and bind (`private-socket.ts`), as the real bridge does beside its TCP
 * port. `home` must be a throwaway directory, never the real user's.
 */
export async function listenPrivately(router: Router, home: string, port: number): Promise<RunningSocket> {
  const path = await preparePrivateSocket({ home, platform: process.platform, uid: process.getuid?.() ?? -1 }, port);
  const server: Server = router.createServer("socket");
  await bindPrivately(server, path);
  return {
    path,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** POSTs JSON and returns status plus parsed body. */
/**
 * The reply token an assembled bridge under test mints for every call (`mintReplyToken`): the
 * real shape, vrt_ and 32 base64url characters, and obviously fake.
 */
export const TEST_REPLY_TOKEN = `vrt_${"T".repeat(32)}`;

export async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", origin: new URL(url).origin, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) };
}

/** POSTs JSON to a bridge's private listener and returns its parsed answer. */
export function postSocketJson(socketPath: string, path: string, body: unknown, headers: Readonly<Record<string, string>> = {}): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      res.on("error", reject);
      res.on("end", () => {
        try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown }); }
        catch (error) { reject(error instanceof Error ? error : new Error(String(error))); }
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

/** Requires a started bridge to have a private socket before a terminal test addresses it. */
export function requireSocket(path: string | null): string {
  if (path === null) throw new Error("test bridge has no private socket");
  return path;
}

/** Distinguishes the command ids {@link startCall} sends. */
let startCallCount = 0;

/**
 * Starts a call on the bridge at `baseUrl` as the laptop page `clientId` does: `call.start` from
 * the page's media surface, posted to the surface command route. Resolves the HTTP status and the
 * bridge's answer (an `ack` whose `result` holds the SDP answer, or a `rejected`).
 */
export async function startCall(
  baseUrl: string,
  call: { readonly clientId: string; readonly sdpOffer?: string; readonly user?: string },
): Promise<{ status: number; body: unknown }> {
  const sdpOffer = call.sdpOffer ?? "v=0 offer";
  const bindingGeneration = await pageBindingGeneration(baseUrl, call.clientId);
  startCallCount += 1;
  return postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, {
    surface: { host: "page", role: "media", id: call.clientId },
    command: {
      type: "command",
      id: `start-${String(startCallCount)}`,
      name: "call.start",
      args: { sdpOffer, bindingGeneration, ...(call.user === undefined ? {} : { user: call.user }) },
    },
  });
}

/** Reads the binding that a page would see before issuing a Call command. */
export async function pageBindingGeneration(baseUrl: string, clientId: string): Promise<number | null> {
  const query = new URLSearchParams({ host: "page", role: "media", surfaceId: clientId });
  const snapshot = await fetch(`${baseUrl}${SURFACE_SNAPSHOT_PATH}?${query.toString()}`);
  const body = (await snapshot.json()) as { readonly state?: unknown };
  return bridgeStateSchema.parse(body.state).session?.bindingGeneration ?? null;
}

/**
 * GETs `path` with an explicit `Host` header (or none, when `host` is null) and resolves to the
 * status and body text. Uses `node:http` because `fetch` always derives `Host` from the URL. The
 * body is read only for non-2xx responses.
 */
export function getWithHost(
  baseUrl: string,
  path: string,
  host: string | null,
): Promise<{ status: number; body: string }> {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname, port, path, method: "GET", setHost: false, headers: host === null ? {} : { host } },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300) {
          res.destroy();
          resolve({ status, body: "" });
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({ status, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}
