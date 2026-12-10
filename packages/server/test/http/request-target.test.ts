/**
 * Tests the router's request-target boundary. The bridge supports origin-form targets, and an
 * invalid or unsupported target is a client error rather than an exception that can escape the
 * request or upgrade entry point. The requests use a raw TCP connection because higher-level
 * clients validate or normalize the target before Node's HTTP server receives it.
 *
 * @see https://www.rfc-editor.org/rfc/rfc9112#section-3.2.1
 */
import { connect } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { registerApiRoutes } from "../../src/http/api.js";
import { Router } from "../../src/http/router.js";
import { listen, type RunningServer } from "./helpers.js";

/** Which router entry point a raw request must exercise. */
type RawRequestKind = "http" | "upgrade";

/** The status and payload received after sending one raw HTTP/1.1 request. */
interface RawResponse {
  readonly status: number;
  readonly body: string;
}

/**
 * Sends a target exactly as written to the router's real TCP listener. The client asks ordinary
 * requests to close and half-closes upgrades after writing, so every refusal has a finite end.
 */
function sendRawRequest(baseUrl: string, target: string, kind: RawRequestKind): Promise<RawResponse> {
  const { port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: Number(port) });
    const chunks: Buffer[] = [];
    socket.setTimeout(2_000);
    socket.on("connect", () => {
      const upgradeHeaders =
        kind === "upgrade"
          ? [
              "Connection: Upgrade",
              "Upgrade: websocket",
              "Sec-WebSocket-Version: 13",
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            ]
          : ["Connection: close"];
      socket.end(
        [`GET ${target} HTTP/1.1`, `Host: 127.0.0.1:${port}`, ...upgradeHeaders, "", ""].join("\r\n"),
      );
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on("timeout", () => {
      socket.destroy(new Error("the router did not finish the raw request"));
    });
    socket.on("error", reject);
    socket.on("end", () => {
      const response = Buffer.concat(chunks).toString("utf8");
      const separator = response.indexOf("\r\n\r\n");
      const status = /^HTTP\/1\.1 (\d{3}) /.exec(response)?.[1];
      if (separator === -1 || status === undefined) {
        reject(new Error(`invalid raw HTTP response: ${JSON.stringify(response)}`));
        return;
      }
      resolve({ status: Number(status), body: response.slice(separator + 4) });
    });
  });
}

/** A target Node accepts but WHATWG URL parsing rejects as an authority with an invalid port. */
const INVALID_TARGET = "//127.0.0.1:99999/";

let server: RunningServer;

beforeEach(async () => {
  const router = new Router();
  registerApiRoutes(router, { ready: () => Promise.resolve({ outcome: "unknown-session" as const, message: "not under test" }),
    replyToken: () => ({ token: null, handoff: null }),
    say: () => "sent",
    run: "r_test01",
  });
  server = await listen(router);
});

afterEach(async () => {
  await server.close();
});

describe("invalid request targets cannot terminate the bridge", () => {
  it("returns 400 for an invalid HTTP request target and keeps health answering", async () => {
    await expect(sendRawRequest(server.baseUrl, INVALID_TARGET, "http")).resolves.toEqual({
      status: 400,
      body: JSON.stringify({ error: "invalid request target" }),
    });

    expect((await fetch(`${server.baseUrl}/api/health`)).status).toBe(200);
  });

  it("returns 400 for an invalid upgrade request target and keeps health answering", async () => {
    await expect(sendRawRequest(server.baseUrl, INVALID_TARGET, "upgrade")).resolves.toEqual({
      status: 400,
      body: JSON.stringify({ error: "invalid request target" }),
    });

    expect((await fetch(`${server.baseUrl}/api/health`)).status).toBe(200);
  });
});
