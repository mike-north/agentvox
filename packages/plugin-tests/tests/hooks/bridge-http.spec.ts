/**
 * The band's `curl` fallback against a real `curl` and a real HTTP listener: the command
 * `curlArgv` builds, run with `curlInit`'s standard input, must carry the method, headers and body
 * to the server, and `readCurlResult` must read back the server's status and body exactly, or
 * reject as `$.http.fetch` would when nothing listens. The engine tests (`bridge-http.test.tsx`)
 * fake `curl`; this is where the real one is exercised.
 *
 * @see https://curl.se/docs/manpage.html (`-q`, `--noproxy`, `-sS`, `-X`, `-H`, `--data-binary @-`, `-w %{http_code}`)
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { feedStdin } from "./testing/child-stdin";
import {
  curlArgv,
  curlInit,
  isBridgeUrl,
  isNonessentialRefusal,
  readCurlResult,
  socketCheckArgv,
  socketCheckInit,
  verdictStands,
} from "./bridge-http";

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly contentType: string | undefined;
  readonly body: string;
}

let server: Server;
let origin: string;
let home: string;
let socketPath: string;
const seen: Seen[] = [];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => resolve(body));
  });
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "vox-curl-"));
  socketPath = join(home, "bridge.sock");
  server = createServer((req, res) => {
    void readBody(req).then((body) => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", contentType: req.headers["content-type"], body });
      if (req.url === "/missing") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end('{"error":"no such route"}');
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      // Two lines, so a reader that cut at the first newline would lose part of it.
      res.end('{"type":"ack",\n"rev":3}');
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  origin = "http://127.0.0.1:47998";
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(home, { recursive: true, force: true });
});

/**
 * Runs the command `curlArgv` builds, as `$.process.run` would (asynchronously, so this process's
 * server can answer it), and reads it.
 */
async function run(url: string, request: Parameters<typeof curlArgv>[1], env: NodeJS.ProcessEnv = process.env, socket = socketPath) {
  const [command, ...args] = curlArgv(url, request, socket);
  const init = curlInit(request);
  const child = spawn(command ?? "curl", args, { timeout: init.timeoutMs, env: { ...env, HOME: home } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  const checkStdin = feedStdin(child, init.stdin ?? "");
  const exitCode = await new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? 1)));
  checkStdin();
  return readCurlResult({ exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false });
}

describe("the curl fallback against a real server", () => {
  it("posts the method, content type and body, and reads the status and the whole body", async () => {
    seen.length = 0;
    const body = JSON.stringify({ surface: { id: "band-1" }, command: { name: "call.place" } });
    const answer = await run(`${origin}/api/surface/commands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(seen).toEqual([
      { method: "POST", path: "/api/surface/commands", contentType: "application/json", body },
    ]);
    expect(answer).toEqual({ status: 200, ok: true, text: '{"type":"ack",\n"rev":3}' });
  });

  it("makes a GET with no body when the request has none", async () => {
    seen.length = 0;
    await run(`${origin}/api/surface/snapshot?host=claude-code&role=control`, {});
    expect(seen).toEqual([
      { method: "GET", path: "/api/surface/snapshot?host=claude-code&role=control", contentType: undefined, body: "" },
    ]);
  });

  it("reads an error status as not ok, with the server's body", async () => {
    expect(await run(`${origin}/missing`, {})).toEqual({ status: 404, ok: false, text: '{"error":"no such route"}' });
  });

  it("rejects when nothing listens, as a refused fetch would", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    await expect(run(`http://127.0.0.1:${String(port)}/api/health`, {}, process.env, join(home, "absent.sock"))).rejects.toThrow(/curl could not reach the bridge/);
  });
});

/** Personal curl settings must never turn a bridge request into another destination's request. */
describe("the fallback's bridge-only transport boundary", () => {
  it("ignores a curlrc that adds another URL", async () => {
    const home = await mkdtemp(join(tmpdir(), "vox-curl-config-"));
    try {
      await writeFile(join(home, ".curlrc"), `url = "${origin}/unexpected"\n`);
      seen.length = 0;
      await run(`${origin}/api/health`, {}, { ...process.env, CURL_HOME: home });
      expect(seen.map((hit) => hit.path)).toEqual(["/api/health"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reaches the bridge directly even when an HTTP proxy is configured", async () => {
    seen.length = 0;
    await run(`${origin}/api/health`, {}, {
      ...process.env,
      http_proxy: origin,
      HTTP_PROXY: origin,
      all_proxy: origin,
      ALL_PROXY: origin,
      no_proxy: "",
      NO_PROXY: "",
    });
    // A proxy receives an absolute URL; the bridge receives only its own path.
    expect(seen.map((hit) => hit.path)).toEqual(["/api/health"]);
  });
});

describe("readCurlResult", () => {
  it("rejects output with no status line", () => {
    expect(() =>
      readCurlResult({ exitCode: 0, stdout: "no status", stderr: "", isStdoutTruncated: false, isStderrTruncated: false }),
    ).toThrow(/no HTTP status/);
  });

  it("rejects a zero status, which curl writes when no answer came", () => {
    expect(() =>
      readCurlResult({ exitCode: 0, stdout: "\n000", stderr: "", isStdoutTruncated: false, isStderrTruncated: false }),
    ).toThrow(/no HTTP status/);
  });
});

describe("when the fallback applies", () => {
  it("is only for the bridge's own origin", () => {
    expect(isBridgeUrl("http://127.0.0.1:7331/api/health")).toBe(true);
    expect(isBridgeUrl("http://127.0.0.1:7331")).toBe(false);
    expect(isBridgeUrl("http://127.0.0.1:73310/api/health")).toBe(false);
    expect(isBridgeUrl("https://example.com/api/health")).toBe(false);
  });

  it("is only for the host refusing nonessential traffic", () => {
    // The text Claude Code 2.1.285 rejects a hooks module's fetch with when the switch is on.
    const refused = new Error("$.http.fetch: refused: nonessential network traffic is disabled for this session");
    expect(isNonessentialRefusal(refused)).toBe(true);
    expect(isNonessentialRefusal(new Error("agentvox: $.http.fetch: nonessential network traffic is disabled for this session"))).toBe(true);
    expect(isNonessentialRefusal(new Error("$.http.fetch: refused: blocked by policy"))).toBe(false);
    expect(isNonessentialRefusal(new Error("proxy: nonessential network traffic is disabled"))).toBe(false);
    expect(isNonessentialRefusal(new Error(`${refused.message}; another policy also refused it`))).toBe(false);
    expect(isNonessentialRefusal(new Error("connect ECONNREFUSED 127.0.0.1:7331"))).toBe(false);
    expect(isNonessentialRefusal("nonessential network traffic is disabled")).toBe(false);
  });
});

describe("the check of the bridge's socket", () => {
  /** The check's exit status, run as the band runs it, in a home whose run directory has `mode`. */
  function check(mode: number): number | null {
    const home = mkdtempSync(join(tmpdir(), "vox-band-home-"));
    const runDir = join(home, ".agentvox", "run");
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    chmodSync(runDir, mode);
    const [command = "", ...args] = socketCheckArgv(resolve(import.meta.dirname, ".."), 47_996);
    return spawnSync(command, args, { env: { ...process.env, ...socketCheckInit(home).env } }).status;
  }

  it("passes for a private run directory and fails for one others can enter", () => {
    expect(check(0o700)).toBe(0);
    expect(check(0o755)).toBe(1);
  });

  it("stands for a minute when it passed and fifteen seconds when it failed", () => {
    expect(verdictStands(null, 0)).toBe(false);
    expect(verdictStands({ isPrivate: true, at: 1_000 }, 60_999)).toBe(true);
    expect(verdictStands({ isPrivate: true, at: 1_000 }, 61_000)).toBe(false);
    expect(verdictStands({ isPrivate: false, at: 1_000 }, 15_999)).toBe(true);
    expect(verdictStands({ isPrivate: false, at: 1_000 }, 16_000)).toBe(false);
  });

  it("is made again when the clock has gone back", () => {
    expect(verdictStands({ isPrivate: true, at: 1_000 }, 999)).toBe(false);
  });
});
