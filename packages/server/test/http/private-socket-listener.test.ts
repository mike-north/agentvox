/**
 * Integration tests for the bridge's two listeners: a real {@link AgentVoxServer} serves the same
 * routes on its loopback TCP port and on its private socket `~/.agentvox/run/<port>.sock`, and
 * refuses to start when the socket cannot be bound safely. Every bridge here has its own
 * throwaway home, so no test reaches the real user's socket.
 *
 * Expected values come from the local-trust design's stage 2: both listeners on one router, every
 * route still on TCP, the start-up refusals and their messages, stale-socket handling, and no
 * socket on Windows.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-09-local-trust.md (Part 1; "Listeners and routes"; "Failure modes"; "Delivery" stage 2)
 */
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request, type IncomingHttpHeaders } from "node:http";
import { Server as NetServer, connect, createServer } from "node:net";
import { spawn } from "node:child_process";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeSocketPath } from "@agtvox/contracts";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { SURFACE_SNAPSHOT_PATH } from "../../src/http/surface-polling.js";
import { Router, sendJson } from "../../src/http/router.js";
import { PrivateSocketRefusal } from "../../src/private-socket.js";
import { AgentVoxServer } from "../../src/server.js";
import { privateHome } from "../support/private-home.js";
import { listen, listenPrivately } from "./helpers.js";

/** Where a request goes: the TCP port, or the socket file. */
type Target = { readonly port: number } | { readonly socketPath: string };

interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** One HTTP request to `target`, addressed to `127.0.0.1` as every terminal caller addresses it. */
function send(
  target: Target,
  method: string,
  path: string,
  { headers = {}, body }: { headers?: Record<string, string>; body?: string } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        ...("port" in target ? { host: "127.0.0.1", port: target.port } : { socketPath: target.socketPath }),
        method,
        path,
        setHost: false,
        headers: { host: "127.0.0.1", ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** The status line of a WebSocket handshake to `/api/surface` on `target`, then the connection is dropped. */
function handshake(target: Target): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = "port" in target ? connect(target.port, "127.0.0.1") : connect(target.socketPath);
    socket.once("error", reject);
    socket.once("data", (chunk: Buffer) => {
      socket.destroy();
      resolve(chunk.toString("utf8").split("\r\n")[0] ?? "");
    });
    socket.write(
      "GET /api/surface HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
    );
  });
}

/** A TCP port the OS reports free right now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  await new Promise<void>((resolve) => probe.close(() => { resolve(); }));
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

/** Whether anything accepts a TCP connection on `port`. */
function tcpAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      resolve(false);
    });
  });
}

/** Creates `dir` with exactly `mode`, by clearing the umask for the one call. */
function mkdirWithMode(dir: string, mode: number): void {
  const previous = process.umask(0);
  try {
    mkdirSync(dir, { mode });
  } finally {
    process.umask(previous);
  }
}

const servers: AgentVoxServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

/** A bridge with its own home and an empty page directory holding only `index.html`. */
function bridge(
  home: string,
  port = 0,
  platform?: NodeJS.Platform,
  beforePrivateSocket?: (tcpPort: number) => Promise<void>,
): AgentVoxServer {
  const publicDir = join(privateHome(), "public");
  mkdirSync(publicDir);
  writeFileSync(join(publicDir, "index.html"), "<!doctype html><title>page</title>");
  const server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port, openBrowser: false, openaiApiKey: null, openaiProjectId: null },
    publicDir,
    home,
    ...(platform === undefined ? {} : { platform }),
    ...(beforePrivateSocket === undefined ? {} : { beforePrivateSocket }),
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
  });
  servers.push(server);
  return server;
}

/** Starts a bridge and returns where both its listeners are. */
async function started(home = privateHome()): Promise<{ server: AgentVoxServer; tcp: Target; socket: Target; home: string; port: number }> {
  const server = bridge(home);
  const port = await server.listen();
  const socketPath = server.socketPath;
  if (socketPath === null) throw new Error("no socket");
  return { server, tcp: { port }, socket: { socketPath }, home, port };
}

describe("the bridge's two listeners", () => {
  it("reports the TCP listener's state to a terminal caller over the private socket", async () => {
    const { socket } = await started();
    const response = await send(socket, "GET", `${SURFACE_SNAPSHOT_PATH}?host=cli&role=launcher&surfaceId=diagnostic`);
    expect(response.status).toBe(200);
    expect((JSON.parse(response.body) as { state: { tcp: string } }).state.tcp).toBe("listening");
  });
  it("binds the socket at ~/.agentvox/run/<port>.sock under its home, named after its TCP port", async () => {
    const { server, home, port } = await started();
    expect(server.socketPath).toBe(join(home, ".agentvox", "run", `${String(port)}.sock`));
    const info = lstatSync(join(home, ".agentvox", "run", `${String(port)}.sock`));
    expect(info.isSocket()).toBe(true);
    expect(info.mode & 0o077).toBe(0);
    expect(lstatSync(join(home, ".agentvox")).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(home, ".agentvox", "run")).mode & 0o777).toBe(0o700);
  });

  it("answers health on both, naming the same run", async () => {
    const { server, tcp, socket } = await started();
    const overTcp = await send(tcp, "GET", "/api/health");
    const overSocket = await send(socket, "GET", "/api/health");
    expect(overTcp.status).toBe(200);
    expect(overSocket.status).toBe(200);
    expect((JSON.parse(overSocket.body) as { run: string }).run).toBe(server.stateStore.run);
    expect(JSON.parse(overSocket.body)).toEqual(JSON.parse(overTcp.body));
  });

  // Stage 2 keeps every route on TCP and serves the same routes on the socket.
  it.each([
    ["the state snapshot", "GET", `${SURFACE_SNAPSHOT_PATH}?host=cli&role=launcher&surfaceId=diagnostic`, undefined, 200],
    ["say", "POST", "/api/tools/say", JSON.stringify({ text: "Done." }), 200],
    ["a hook from another session", "POST", "/hooks/stop", JSON.stringify({ session_id: "other", hook_event_name: "Stop" }), 200],
    ["the page", "GET", "/", undefined, 200],
  ] as const)("serves %s on both listeners", async (_name, method, path, body, status) => {
    const { tcp, socket } = await started();
    const headers: Record<string, string> = body === undefined ? {} : { "content-type": "application/json" };
    const opts = body === undefined ? { headers } : { headers, body };
    expect((await send(tcp, method, path, opts)).status).toBe(status);
    expect((await send(socket, method, path, opts)).status).toBe(status);
  });

  it("accepts a surface WebSocket on both listeners", async () => {
    const { tcp, socket } = await started();
    expect(await handshake(tcp)).toBe("HTTP/1.1 101 Switching Protocols");
    expect(await handshake(socket)).toBe("HTTP/1.1 101 Switching Protocols");
  });

  it("keeps the Host guard on the socket", async () => {
    const { socket } = await started();
    const res = await send(socket, "GET", "/api/health", { headers: { host: "evil.example" } });
    expect(res.status).toBe(403);
  });

  // No browser page can open a Unix socket, so an Origin there was relayed by something else.
  it("refuses any Origin on the socket, even the page's own, while TCP still takes the page's", async () => {
    const { tcp, socket, port } = await started();
    const pageOrigin = `http://127.0.0.1:${String(port)}`;
    expect((await send(tcp, "GET", "/api/health", { headers: { origin: pageOrigin } })).status).toBe(200);
    expect((await send(socket, "GET", "/api/health", { headers: { origin: pageOrigin } })).status).toBe(403);
    expect((await send(socket, "GET", "/api/health", { headers: { origin: "https://evil.example" } })).status).toBe(403);
  });

  it("removes its socket file when it stops", async () => {
    const { server, socket } = await started();
    const path = "socketPath" in socket ? socket.socketPath : "";
    await server.close();
    expect(existsSync(path)).toBe(false);
  });
});

describe("routes see which listener a request came in on", () => {
  it("names tcp for the port and socket for the private socket", async () => {
    const router = new Router();
    router.on("GET", "/which", (_req, res, ctx) => {
      sendJson(res, 200, { listener: ctx.listener });
    });
    const tcp = await listen(router);
    const port = Number(new URL(tcp.baseUrl).port);
    const socket = await listenPrivately(router, privateHome(), port);
    try {
      expect(JSON.parse((await send({ port }, "GET", "/which")).body)).toEqual({ listener: "tcp" });
      expect(JSON.parse((await send({ socketPath: socket.path }, "GET", "/which")).body)).toEqual({ listener: "socket" });
    } finally {
      await socket.close();
      await tcp.close();
    }
  });
});

describe("start-up refusals", () => {
  /** Starts a bridge on a fixed free port and returns its rejection, and whether the port was left listening. */
  async function refusedStart(home: string): Promise<{ err: unknown; tcpLeftOpen: boolean }> {
    const port = await freePort();
    const err: unknown = await bridge(home, port)
      .listen()
      .then(
        () => null,
        (e: unknown) => e,
      );
    return { err, tcpLeftOpen: await tcpAnswers(port) };
  }

  it("refuses a run directory others can read, saying how to fix it, and listens on nothing", async () => {
    const home = privateHome();
    mkdirWithMode(join(home, ".agentvox"), 0o700);
    mkdirWithMode(join(home, ".agentvox", "run"), 0o755);
    const { err, tcpLeftOpen } = await refusedStart(home);
    expect(err).toBeInstanceOf(PrivateSocketRefusal);
    expect((err as Error).message).toBe(
      "Agent Vox won't start: ~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run).",
    );
    expect(tcpLeftOpen).toBe(false);
    expect(lstatSync(join(home, ".agentvox", "run")).mode & 0o777).toBe(0o755);
  });

  it("refuses a ~/.agentvox others can write, and listens on nothing", async () => {
    const home = privateHome();
    mkdirWithMode(join(home, ".agentvox"), 0o777);
    const { err, tcpLeftOpen } = await refusedStart(home);
    expect((err as Error).message).toBe(
      "Agent Vox won't start: ~/.agentvox must belong to you and be private (chmod 700 ~/.agentvox).",
    );
    expect(tcpLeftOpen).toBe(false);
  });

  it("refuses a home whose socket path is too long for this system", async () => {
    const home = join(privateHome(), "h".repeat(120));
    mkdirSync(home);
    const { err, tcpLeftOpen } = await refusedStart(home);
    expect((err as PrivateSocketRefusal).reason).toBe("path-too-long");
    expect((err as Error).message).toBe("Agent Vox won't start: the socket path in your home folder is too long for this system.");
    expect(tcpLeftOpen).toBe(false);
  });

  it("refuses an over-long path on an OS-assigned port too, after closing the port it had bound", async () => {
    const home = join(privateHome(), "h".repeat(120));
    mkdirSync(home);
    const server = bridge(home);
    // The OS-assigned port is unknown to the test, so count this process's TCP listeners instead.
    const tcpListeners = (): number => process.getActiveResourcesInfo().filter((r) => r === "TCPServerWrap").length;
    const before = tcpListeners();
    const err: unknown = await server.listen().then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as PrivateSocketRefusal).reason).toBe("path-too-long");
    expect(server.socketPath).toBeNull();
    // A closed listener's handle leaves the list once libuv's close callback has run.
    await vi.waitFor(() => {
      expect(tcpListeners()).toBe(before);
    });
  });

  it("settles a refusal even when a page's WebSocket upgraded while the TCP port was up (refusal must not hang on an upgraded connection)", async () => {
    const home = join(privateHome(), "h".repeat(120));
    mkdirSync(home);
    const held: ReturnType<typeof connect>[] = [];
    // In the window between TCP listening and the socket refusal, a page upgrades a WebSocket and
    // never closes it.
    const holdUpgrade = (port: number): Promise<void> => {
      return new Promise((resolve, reject) => {
        const socket = connect(port, "127.0.0.1");
        held.push(socket);
        socket.once("error", reject);
        socket.once("data", (chunk: Buffer) => {
          expect(chunk.toString("utf8").split("\r\n")[0]).toContain("101");
          resolve();
        });
        socket.write(
          "GET /api/surface HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        );
      });
    };
    const server = bridge(home, 0, undefined, holdUpgrade);
    try {
      const outcome = await Promise.race([
        server.listen().then(
          () => "listened",
          (e: unknown) => (e as PrivateSocketRefusal).reason,
        ),
        new Promise<string>((resolve) => setTimeout(() => {
            resolve("hung");
          }, 5_000)),
      ]);
      expect(outcome).toBe("path-too-long");
    } finally {
      for (const socket of held) socket.destroy();
    }
  }, 15_000);

  it("refuses with 'already running' when a bridge answers on the port's socket, and leaves that bridge serving", async () => {
    const first = await started();
    const err: unknown = await bridge(first.home, first.port)
      .listen()
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect((err as PrivateSocketRefusal).reason).toBe("already-running");
    expect((err as Error).message).toBe("Agent Vox is already running.");
    expect((await send(first.socket, "GET", "/api/health")).status).toBe(200);
    expect((await send(first.tcp, "GET", "/api/health")).status).toBe(200);
  });

  // Regression (B1): a start whose connect to the port's socket was denied took the failed connect
  // for a stale file and deleted it. The port is free here, so the socket check is reached.
  it("refuses, and leaves alone, a socket it may not connect to", async () => {
    const home = privateHome();
    const port = await freePort();
    const path = bridgeSocketPath(home, port);
    mkdirWithMode(join(home, ".agentvox"), 0o700);
    mkdirWithMode(join(home, ".agentvox", "run"), 0o700);
    // A listening socket whose mode-000 file this process may not connect to (EACCES).
    const socketHolder = createServer();
    const previous = process.umask(0o777);
    try {
      await new Promise<void>((resolve) => socketHolder.listen(path, resolve));
    } finally {
      process.umask(previous);
    }
    try {
      const err: unknown = await bridge(home, port)
        .listen()
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect((err as PrivateSocketRefusal).reason).toBe("socket-unchecked");
      expect((err as Error).message).toBe(
        `Agent Vox won't start: it can't tell whether a running Agent Vox owns ~/.agentvox/run/${String(port)}.sock (EACCES), so it left the file alone.`,
      );
      expect(lstatSync(path).isSocket()).toBe(true);
      // The refused start released the port it had bound.
      await expect(send({ port }, "GET", "/api/health")).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => socketHolder.close(() => { resolve(); }));
    }
  });

  // Regression (B2): with the socket checked before TCP, two starts racing for one port in one home
  // both reached the socket; the loser unlinked the winner's fresh socket, then died on EADDRINUSE,
  // and its close left the winner with no socket file.
  it("leaves the winner its socket when two starts race for one port in one home", async () => {
    const home = privateHome();
    const port = await freePort();
    // Every start finds the same stale file, as after a bridge killed without closing.
    mkdirWithMode(join(home, ".agentvox"), 0o700);
    mkdirWithMode(join(home, ".agentvox", "run"), 0o700);
    const child = spawn(process.execPath, [
      "-e",
      `require("node:net").createServer().listen(${JSON.stringify(bridgeSocketPath(home, port))}, () => process.kill(process.pid, "SIGKILL"))`,
    ]);
    await new Promise((resolve) => child.once("exit", resolve));
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => bridge(home, port).listen()));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const path = bridgeSocketPath(home, port);
    expect(lstatSync(path).isSocket()).toBe(true);
    expect((await send({ socketPath: path }, "GET", "/api/health")).status).toBe(200);
  });

  it("removes a stale socket a stopped bridge left behind, and starts", async () => {
    const home = privateHome();
    const port = await freePort();
    const path = bridgeSocketPath(home, port);
    mkdirWithMode(join(home, ".agentvox"), 0o700);
    mkdirWithMode(join(home, ".agentvox", "run"), 0o700);
    // A bridge killed without closing leaves its socket file with nobody listening.
    const child = spawn(process.execPath, [
      "-e",
      `require("node:net").createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, "SIGKILL"))`,
    ]);
    await new Promise((resolve) => child.once("exit", resolve));
    expect(lstatSync(path).isSocket()).toBe(true);

    const server = bridge(home, port);
    expect(await server.listen()).toBe(port);
    expect((await send({ socketPath: path }, "GET", "/api/health")).status).toBe(200);
  });

  // A sandbox without network access (Codex's workspace-write default) denied the TCP bind, and
  // the bridge reported only the raw "listen EPERM" instead of what to allow.
  it.each(["EPERM", "EACCES"])("bug: a TCP bind the system denies (%s) is not explained", async (code) => {
    const denied = vi.spyOn(NetServer.prototype, "listen").mockImplementationOnce(function (this: NetServer) {
      process.nextTick(() => this.emit("error", Object.assign(new Error(`listen ${code}`), { code })));
      return this;
    });
    try {
      const home = privateHome();
      const err: unknown = await bridge(home, 47995).listen().then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(PrivateSocketRefusal);
      expect((err as PrivateSocketRefusal).reason).toBe("not-permitted");
      expect((err as Error).message).toBe(
        `Agent Vox won't start: it is not allowed to listen on 127.0.0.1 (${code}). If a sandbox runs this command, such as a coding agent's, allow it network access and start again.`,
      );
      expect(existsSync(bridgeSocketPath(home, 47995))).toBe(false);
    } finally {
      denied.mockRestore();
    }
  });

  it("names the occupied port when TCP is taken, leaving no socket behind", async () => {
    const holder = createHttpServer((_req, res) => { res.end('{"ok":true,"version":"1"}'); });
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const address = holder.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    try {
      const home = privateHome();
      const err: unknown = await bridge(home, address.port)
        .listen()
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(PrivateSocketRefusal);
      expect((err as PrivateSocketRefusal).reason).toBe("port-in-use");
      expect((err as Error).message).not.toContain("older Agent Vox");
      expect(existsSync(bridgeSocketPath(home, address.port))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => holder.close(() => { resolve(); }));
    }
  });

  it("qualifies the diagnosis when the occupied port returns the bridge health shape", async () => {
    const holder = createHttpServer((_req, res) => { res.end('{"ok":true,"version":"1","run":"prior-run"}'); });
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const address = holder.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    try {
      await expect(bridge(privateHome(), address.port).listen()).rejects.toThrow(/appears to be an older Agent Vox/);
    } finally {
      await new Promise<void>((resolve) => holder.close(() => { resolve(); }));
    }
  });

  it("does not follow a port holder's health redirect", async () => {
    let redirected = false;
    const destination = createHttpServer((_req, res) => { redirected = true; res.end('{"ok":true,"version":"1"}'); });
    await new Promise<void>((resolve) => destination.listen(0, "127.0.0.1", resolve));
    const address = destination.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const holder = createHttpServer((_req, res) => { res.writeHead(302, { location: `http://127.0.0.1:${String(address.port)}/` }); res.end(); });
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const occupied = holder.address();
    if (occupied === null || typeof occupied === "string") throw new Error("no port");
    try {
      await expect(bridge(privateHome(), occupied.port).listen()).rejects.toThrow("already in use");
      expect(redirected).toBe(false);
    } finally {
      await new Promise<void>((resolve) => holder.close(() => { resolve(); }));
      await new Promise<void>((resolve) => destination.close(() => { resolve(); }));
    }
  });
});

describe("on Windows", () => {
  it("starts on TCP alone, with no socket and no run directory", async () => {
    const home = privateHome();
    const server = bridge(home, 0, "win32");
    const port = await server.listen();
    expect(server.socketPath).toBeNull();
    expect(existsSync(join(home, ".agentvox", "run"))).toBe(false);
    expect((await send({ port }, "GET", "/api/health")).status).toBe(200);
  });
});

/**
 * The user's real socket path belongs to the bridge that may be carrying their call, so no test
 * may bind, probe or remove it. These pin the two guards that make that so.
 */
describe("tests never touch the real user's socket", () => {
  it("runs every test file with HOME pointed at a throwaway directory", () => {
    const realHome = userInfo().homedir;
    expect(homedir()).not.toBe(realHome);
    expect(homedir().startsWith(tmpdir())).toBe(true);
  });

  it("binds each test bridge's socket under its own temp home, never under the account's home", async () => {
    const { server, port } = await started();
    const realHome = userInfo().homedir;
    expect(server.socketPath?.startsWith(tmpdir())).toBe(true);
    expect(server.socketPath).not.toBe(bridgeSocketPath(realHome, port));
    expect(server.socketPath?.startsWith(`${realHome}/`)).toBe(false);
  });
});
