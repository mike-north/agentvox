/**
 * Shared helpers for HTTP-level tests: start a {@link Router} on an ephemeral port, post JSON, and
 * start a call on an assembled bridge the way the companion page does.
 */
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import type { Router } from "../../src/http/router.js";

export interface RunningServer {
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}

/** Listens on 127.0.0.1 with an OS-assigned port. */
export async function listen(router: Router): Promise<RunningServer> {
  const server: Server = router.createServer();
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
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) };
}

/** Distinguishes the command ids {@link startCall} sends. */
let startCallCount = 0;

/**
 * Starts a call on the bridge at `baseUrl` as the laptop page `clientId` does: `call.start` from
 * the page's media surface, posted to the surface command route. Resolves the HTTP status and the
 * bridge's answer (an `ack` whose `result` holds the SDP answer, or a `rejected`).
 */
export function startCall(
  baseUrl: string,
  call: { readonly clientId: string; readonly sdpOffer?: string; readonly user?: string },
): Promise<{ status: number; body: unknown }> {
  const sdpOffer = call.sdpOffer ?? "v=0 offer";
  startCallCount += 1;
  return postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, {
    surface: { host: "page", role: "media", id: call.clientId },
    command: {
      type: "command",
      id: `start-${String(startCallCount)}`,
      name: "call.start",
      args: call.user === undefined ? { sdpOffer } : { sdpOffer, user: call.user },
    },
  });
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
