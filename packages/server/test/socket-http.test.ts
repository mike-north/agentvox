/**
 * The diagnostic probe's deadline and body limit over a scratch Unix socket, and the check both
 * clients make before they connect to the bridge's socket: a listener that another account could
 * have planted there receives nothing.
 * @see ../../../docs/superpowers/specs/2026-11-09-local-trust.md (Part 1, "Files and permissions")
 */
import { once } from "node:events";
import { chmodSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bridgeSocketPath } from "@agtvox/contracts";
import { getOverSocket, probeBridgeSocket, socketFetch } from "../src/socket-http.js";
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

describe("a client of the bridge's socket", () => {
  const PORT = 47_998;
  const URL = `http://127.0.0.1:${String(PORT)}/api/health`;

  /** A home whose bridge socket is live, with the paths a test may tamper with. */
  async function liveHome(): Promise<{ home: string; state: string; run: string; socket: string; hits: () => number }> {
    const home = privateHome();
    const socket = bridgeSocketPath(home, PORT);
    const run = dirname(socket);
    mkdirSync(run, { recursive: true, mode: 0o700 });
    let hits = 0;
    server = createServer((_req, res) => { hits += 1; res.end('{"run":"r1"}'); });
    server.listen(socket);
    await once(server, "listening");
    return { home, state: dirname(run), run, socket, hits: () => hits };
  }

  const STATE_ADVICE = "~/.agentvox must belong to you and be private (chmod 700 ~/.agentvox).";
  const RUN_ADVICE = "~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run).";

  it("reaches a socket in private directories, with a state directory others may read", async () => {
    const live = await liveHome();
    chmodSync(live.state, 0o755);

    const res = await socketFetch(PORT, live.home)(URL);
    expect(await res.json()).toEqual({ run: "r1" });
    await expect(probeBridgeSocket(live.socket, "/api/health", 2_000)).resolves.toEqual({
      kind: "answered", status: 200, body: { run: "r1" },
    });
  });

  it.each<[string, (live: { state: string; run: string }) => void, string]>([
    ["a group-writable state directory", ({ state }) => { chmodSync(state, 0o770); }, STATE_ADVICE],
    ["a symlinked state directory", ({ state }) => { renameSync(state, `${state}-real`); symlinkSync(`${state}-real`, state); }, STATE_ADVICE],
    ["a run directory others can enter", ({ run }) => { chmodSync(run, 0o755); }, RUN_ADVICE],
    ["a run directory its owner cannot write", ({ run }) => { chmodSync(run, 0o500); }, RUN_ADVICE],
    ["a symlinked run directory", ({ run }) => { renameSync(run, `${run}-real`); symlinkSync(`${run}-real`, run); }, RUN_ADVICE],
  ])("sends nothing through %s", async (_name, tamper, advice) => {
    const live = await liveHome();
    tamper(live);

    await expect(socketFetch(PORT, live.home)(URL, { method: "POST", body: "secret" })).rejects.toMatchObject({
      name: "TypeError", message: "fetch failed", cause: { message: advice },
    });
    await expect(probeBridgeSocket(live.socket, "/api/health", 2_000)).resolves.toEqual({ kind: "untrusted", message: advice });
    expect(live.hits()).toBe(0);
  });

  it("sends nothing through a symlink at the socket's own path", async () => {
    const live = await liveHome();
    renameSync(live.socket, `${live.socket}-real`);
    symlinkSync(`${live.socket}-real`, live.socket);

    await expect(socketFetch(PORT, live.home)(URL)).rejects.toMatchObject({ message: "fetch failed" });
    await expect(probeBridgeSocket(live.socket, "/api/health", 2_000)).resolves.toMatchObject({ kind: "untrusted" });
    expect(live.hits()).toBe(0);
  });

  it("refuses a file that is not a socket", async () => {
    const home = privateHome();
    const socket = bridgeSocketPath(home, PORT);
    mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
    writeFileSync(socket, "");
    await expect(probeBridgeSocket(socket, "/api/health", 2_000)).resolves.toMatchObject({ kind: "untrusted" });
  });

  it("reports a bridge that never ran as absent, and creates nothing", async () => {
    const home = privateHome();
    await expect(socketFetch(PORT, home)(URL)).rejects.toMatchObject({ message: "fetch failed", cause: { code: "ENOENT" } });
    await expect(probeBridgeSocket(bridgeSocketPath(home, PORT), "/api/health", 2_000)).resolves.toEqual({ kind: "absent" });
    expect(() => { mkdirSync(join(home, ".agentvox")); }).not.toThrow();
  });
});
