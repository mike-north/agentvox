/** Exercises the diagnostic probe's deadline and body limit over a scratch Unix socket. */
import { once } from "node:events";
import { createServer, type RequestListener, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getOverSocket } from "../src/socket-http.js";
import { privateHome } from "./support/private-home.js";

let server: Server | undefined;

async function listen(handler: RequestListener): Promise<string> {
  const socketPath = join(privateHome(), "health.sock");
  server = createServer(handler);
  server.listen(socketPath);
  await once(server, "listening");
  return socketPath;
}

afterEach(async () => {
  if (server === undefined) return;
  const closing = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closing;
  server = undefined;
});

function watchDisconnect(): { closedEarly: Promise<boolean>; record: (closedEarly: boolean) => void } {
  let record!: (closedEarly: boolean) => void;
  const closedEarly = new Promise<boolean>((resolve) => { record = resolve; });
  return { closedEarly, record };
}

describe("getOverSocket", () => {
  it("times out at the total deadline while health response chunks are still arriving", async () => {
    const disconnected = watchDisconnect();
    let chunksSent = 0;
    const socketPath = await listen((_req, res) => {
      res.write("{");
      const interval = setInterval(() => {
        res.write(" ");
        chunksSent += 1;
        if (chunksSent === 30) res.end("}");
      }, 10);
      res.once("close", () => {
        clearInterval(interval);
        disconnected.record(!res.writableEnded);
      });
    });

    await expect(getOverSocket(socketPath, "/api/health", 150)).resolves.toEqual({ kind: "timeout" });
    expect(chunksSent).toBeGreaterThan(0);
    await expect(disconnected.closedEarly).resolves.toBe(true);
  });

  it("rejects an oversized health response before the peer ends it", async () => {
    const disconnected = watchDisconnect();
    const body = Buffer.from(JSON.stringify("é".repeat(32 * 1024 - 1) + "a"));
    const socketPath = await listen((_req, res) => {
      res.write(body.subarray(0, 32 * 1024));
      res.write(body.subarray(32 * 1024));
      const finish = setTimeout(() => { res.end(); }, 300);
      res.once("close", () => {
        clearTimeout(finish);
        disconnected.record(!res.writableEnded);
      });
    });

    await expect(getOverSocket(socketPath, "/api/health", 2_000)).resolves.toEqual({
      kind: "failed",
      message: "Health response exceeds 65536 bytes",
    });
    await expect(disconnected.closedEarly).resolves.toBe(true);
  });

  it("accepts and parses a health response exactly at the byte limit", async () => {
    const body = "é".repeat(32 * 1024 - 1);
    const socketPath = await listen((_req, res) => { res.end(JSON.stringify(body)); });

    await expect(getOverSocket(socketPath, "/api/health", 2_000)).resolves.toEqual({
      kind: "answered",
      status: 200,
      body,
    });
  });
});
