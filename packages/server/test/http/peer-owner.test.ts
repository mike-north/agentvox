/**
 * Only the bridge's own user may use its TCP port: the lookup of whose connection it is, against
 * hand-written tables and the real operating system, and the router's refusal on both kinds of
 * request. Another account cannot be created here, so the assembled bridge is given the verdict one
 * would get.
 *
 * @see https://man7.org/linux/man-pages/man5/proc_net.5.html
 */
import { mkdtempSync } from "node:fs";
import { Agent, request } from "node:http";
import { createServer, connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { peerIsSameUser } from "../../src/http/peer-owner.js";
import { Router } from "../../src/http/router.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { AgentVoxServer } from "../../src/server.js";
import { privateHome } from "../support/private-home.js";
import { listen, postSocketJson, requireSocket } from "./helpers.js";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

/** Port 51966 is CAFE and 7331 is 1CA3 in the table's hexadecimal. */
const CONNECTION = { peerPort: 51966, bridgePort: 7331 };
const HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const row = (local: string, remote: string, uid: number, inode: number) =>
  `   1: ${local} ${remote} 01 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 ${String(inode)} 1 0000000000000000 20 4 30 10 -1`;

function linux(uid: number, tcp: string[], tcp6: string[] = []) {
  return {
    platform: "linux" as const, uid,
    readTable: (path: string) => Promise.resolve([HEADER, ...(path.endsWith("6") ? tcp6 : tcp)].join("\n")),
  };
}

describe("whose connection it is, on Linux", () => {
  const client = "0100007F:CAFE";
  const bridge = "0100007F:1CA3";

  it("accepts the user's own client end", async () => {
    expect(await peerIsSameUser(CONNECTION, linux(501, [row(client, bridge, 501, 77)]))).toBe(true);
  });

  it("refuses another account's, whichever end is listed first", async () => {
    // The bridge's own end is in the table too, and belongs to the user.
    expect(await peerIsSameUser(CONNECTION, linux(501, [row(bridge, client, 501, 78), row(client, bridge, 502, 77)]))).toBe(false);
  });

  it("does not take a connection to another port, or none, for this one", async () => {
    expect(await peerIsSameUser(CONNECTION, linux(501, [row(client, "0100007F:1CA4", 501, 77)]))).toBe(false);
    expect(await peerIsSameUser(CONNECTION, linux(501, []))).toBe(false);
  });

  it("refuses a closed connection even when the bridge runs as root, since the kernel lists it as uid 0", async () => {
    expect(await peerIsSameUser(CONNECTION, linux(0, [row(client, bridge, 0, 0)]))).toBe(false);
  });

  it("finds a client that used an IPv6 socket", async () => {
    const mapped = "0000000000000000FFFF00000100007F";
    expect(await peerIsSameUser(CONNECTION, linux(501, [], [row(`${mapped}:CAFE`, `${mapped}:1CA3`, 501, 77)]))).toBe(true);
    expect(await peerIsSameUser(CONNECTION, linux(501, [], [row(`${mapped}:CAFE`, `${mapped}:1CA3`, 502, 77)]))).toBe(false);
  });

  it("refuses when the tables cannot be read", async () => {
    expect(await peerIsSameUser(CONNECTION, { platform: "linux", uid: 501, readTable: () => Promise.reject(new Error("no /proc")) })).toBe(false);
  });
});

describe("whose connection it is, on macOS", () => {
  const mac = (answer: () => Promise<string>) => ({ platform: "darwin" as const, uid: 501, runCommand: answer });

  it("accepts a client end lsof lists among the user's own, and nothing else", async () => {
    expect(await peerIsSameUser(CONNECTION, mac(() => Promise.resolve("p900\nf20\nn127.0.0.1:51966->127.0.0.1:7331\n")))).toBe(true);
    // The bridge's own end of the same connection names the ports the other way round.
    expect(await peerIsSameUser(CONNECTION, mac(() => Promise.resolve("p800\nf9\nn127.0.0.1:7331->127.0.0.1:51966\n")))).toBe(false);
  });

  it("refuses when lsof lists nothing, which it reports by failing", async () => {
    expect(await peerIsSameUser(CONNECTION, mac(() => Promise.reject(new Error("exit 1"))))).toBe(false);
  });

  it("asks only for the user's own processes and that one port", async () => {
    const calls: string[][] = [];
    await peerIsSameUser(CONNECTION, { platform: "darwin", uid: 501, runCommand: (file, args) => { calls.push([file, ...args]); return Promise.resolve(""); } });
    expect(calls).toHaveLength(1);
    const [file, ...args] = calls[0] ?? [];
    expect(file).toBe("/usr/sbin/lsof");
    expect(args).toEqual(["-nP", "-a", "-u", "501", "-iTCP@127.0.0.1:51966", "-Fn"]);
  });
});

it.runIf(process.platform === "linux" || process.platform === "darwin")("recognises this user's real connection, and not under another uid", async () => {
  let accepted!: (socket: Socket) => void;
  const arrived = new Promise<Socket>((resolve) => { accepted = resolve; });
  const server = createServer((socket) => { accepted(socket); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const client = connect(port, "127.0.0.1");
  closers.push(() => new Promise((resolve) => { client.destroy(); server.close(() => { resolve(); }); }));
  const peer = await arrived;
  const connection = { peerPort: peer.remotePort ?? 0, bridgePort: port };
  const uid = process.getuid?.() ?? -1;
  expect(await peerIsSameUser(connection, { platform: process.platform, uid })).toBe(true);
  expect(await peerIsSameUser(connection, { platform: process.platform, uid: uid + 1 })).toBe(false);
});

/** The status a WebSocket handshake to `url` ends with: 101, or the refusal's. */
function handshake(url: string, origin: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { origin });
    ws.on("open", () => { ws.close(); resolve(101); });
    ws.on("unexpected-response", (_req, res) => { res.resume(); resolve(res.statusCode ?? 0); });
    ws.on("error", reject);
  });
}

describe("the bridge's TCP port", () => {
  async function bridge(sameUser: boolean) {
    const events: EmitInput<EventKind>[] = [];
    let commands = 0;
    const server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
      publicDir: mkdtempSync(join(tmpdir(), "vox-peer-")), home: privateHome(),
      peerIsSameUser: () => Promise.resolve(sameUser),
      emit: (event) => {
        events.push(event);
        if (event.kind === "surface.command") commands += 1;
      },
    });
    closers.push(() => server.close());
    const port = await server.listen();
    return { server, events, origin: `http://127.0.0.1:${String(port)}`, port, commands: () => commands };
  }
  const mint = { surface: { host: "page", role: "media", id: "page-1" }, command: { type: "command", id: "m1", name: "remoteLink.mint", args: {} } };

  it("bug: another account can mint a phone link, read state or open the surface socket by claiming the page's origin", async () => {
    const h = await bridge(false);
    const headers = { "content-type": "application/json", origin: h.origin };
    const minted = await fetch(`${h.origin}/api/surface/commands`, { method: "POST", headers, body: JSON.stringify(mint) });
    expect(minted.status).toBe(403);
    expect((await fetch(`${h.origin}/api/surface/snapshot?host=page&role=media&surfaceId=page-1`)).status).toBe(403);
    expect((await fetch(`${h.origin}/`)).status).toBe(403);
    expect(await handshake(`ws://127.0.0.1:${String(h.port)}/api/surface`, h.origin)).toBe(403);
    expect(h.commands()).toBe(0);
    expect(h.events.filter((event) => event.kind === "http.refused").map((event) => event.data)).toEqual([
      { method: "POST", path: "/api/surface/commands", reason: "peer" },
      { method: "GET", path: "/api/surface/snapshot", reason: "peer" },
      { method: "GET", path: "/", reason: "peer" },
      { method: "GET", path: "/api/surface", reason: "peer" },
    ]);
    // The private socket is the user's by its directory, so it never needs the lookup.
    const { status } = await postSocketJson(requireSocket(h.server.socketPath), "/api/surface/commands", mint);
    expect(status).toBe(200);
  });

  it("serves the user's own page as before", async () => {
    const h = await bridge(true);
    expect((await fetch(`${h.origin}/api/health`)).status).toBe(200);
    expect(await handshake(`ws://127.0.0.1:${String(h.port)}/api/surface`, h.origin)).toBe(101);
  });
});

// Linux routes all of 127.0.0.0/8 to loopback; macOS configures only 127.0.0.1.
it.runIf(process.platform === "linux")("bug: another account passes by reusing the user's port from another loopback address", async () => {
  const server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "fake", openaiProjectId: "fake" },
    publicDir: mkdtempSync(join(tmpdir(), "vox-peer-")), home: privateHome(),
  });
  closers.push(() => server.close());
  const port = await server.listen();
  /** The status line a bare request gets on a connection from `localAddress`, which stays open. */
  const ask = async (localAddress: string, localPort?: number): Promise<{ status: string; localPort: number }> => {
    const client = connect({ port, host: "127.0.0.1", localAddress, ...(localPort === undefined ? {} : { localPort }) });
    closers.push(() => { client.destroy(); return Promise.resolve(); });
    client.write(`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${String(port)}\r\n\r\n`);
    const answer = await new Promise<string>((resolve, reject) => {
      client.once("data", (chunk: Buffer) => { resolve(chunk.toString("utf8")); });
      client.once("error", reject);
    });
    return { status: answer.split("\r\n")[0] ?? "", localPort: client.localPort ?? 0 };
  };
  const own = await ask("127.0.0.1");
  expect(own.status).toBe("HTTP/1.1 200 OK");
  expect((await ask("127.0.0.2", own.localPort)).status).toBe("HTTP/1.1 403 Forbidden");
});

it("asks once for a connection that carries several requests", async () => {
  let asked = 0;
  const router = new Router({ admitPeer: () => { asked += 1; return Promise.resolve(true); } });
  router.on("POST", "/echo", async (_req, res, ctx) => { res.end(await ctx.text()); });
  const running = await listen(router);
  closers.push(running.close);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const post = (body: string): Promise<string> => new Promise((resolve, reject) => {
    const req = request(`${running.baseUrl}/echo`, { method: "POST", agent }, (res) => {
      let answer = "";
      res.on("data", (chunk: Buffer) => { answer += chunk.toString("utf8"); });
      res.on("end", () => { resolve(answer); });
    });
    req.on("error", reject);
    req.end(body);
  });
  expect(await Promise.all([post("one"), post("two")])).toEqual(["one", "two"]);
  agent.destroy();
  expect(asked).toBe(1);
});
