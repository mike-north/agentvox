/**
 * Tests for the router's loopback `Host` allowlist, the DNS-rebinding guard: a hostile page that
 * points its own name at 127.0.0.1 reaches the bridge with that name in `Host`, and must be refused
 * on every surface (API routes, the event stream, static files) before any handler runs.
 *
 * @see https://www.rfc-editor.org/rfc/rfc9110#name-host-and-authority (Host carries host[:port])
 * @see https://en.wikipedia.org/wiki/DNS_rebinding
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ServerStatus } from "../../src/core/contracts.js";
import { registerApiRoutes } from "../../src/http/api.js";
import { Router } from "../../src/http/router.js";
import { UiStream } from "../../src/http/ui-stream.js";
import { getWithHost, listen, type RunningServer } from "./helpers.js";

const STATUS: ServerStatus = {
  boundSession: null,
  sessionReachable: false,
  voiceConnected: false,
  voiceMuted: false,
  activeDelegationId: null,
  pendingPermission: null,
  hooksSeen: false,
  mailbox: null,
};

let staticDir: string;
let server: RunningServer;
let stream: UiStream;
let port: string;

beforeAll(() => {
  staticDir = mkdtempSync(join(tmpdir(), "host-guard-"));
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>page</title>");
});

afterAll(() => {
  rmSync(staticDir, { recursive: true, force: true });
});

beforeEach(async () => {
  const router = new Router();
  registerApiRoutes(router, {
    createVoiceSession: () => Promise.reject(new Error("unused")),
    getStatus: () => STATUS,
    onEvent: () => undefined,
    bind: () => Promise.resolve(STATUS),
    endConversation: () => undefined,
    endVoice: () => Promise.resolve(false),
    setMuted: () => false,
    focusPage: () => Promise.resolve(false),
    mintMailboxLink: null,
  });
  stream = new UiStream({ heartbeatMs: 60_000 });
  stream.register(router);
  router.serveStatic(staticDir);
  server = await listen(router);
  port = new URL(server.baseUrl).port;
});

afterEach(async () => {
  stream.close();
  await server.close();
});

const PATHS = ["/api/health", "/api/state", "/api/events", "/index.html"] as const;

describe("loopback Host allowlist (DNS-rebinding guard)", () => {
  for (const path of PATHS) {
    it(`refuses ${path} for a foreign Host with 403`, async () => {
      const res = await getWithHost(server.baseUrl, path, "evil.example");
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toEqual({ error: "host not allowed" });
    });
  }

  it("refuses a foreign Host that carries a loopback port", async () => {
    const res = await getWithHost(server.baseUrl, "/api/state", `evil.example:${port}`);
    expect(res.status).toBe(403);
  });

  it("refuses a name that merely starts with an allowed host", async () => {
    const res = await getWithHost(server.baseUrl, "/api/state", "localhost.evil.example");
    expect(res.status).toBe(403);
  });

  it("refuses a request with no Host header", async () => {
    const res = await getWithHost(server.baseUrl, "/api/state", null);
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "host not allowed" });
  });

  for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
    it(`serves ${host}:<port>`, async () => {
      for (const path of PATHS) {
        const res = await getWithHost(server.baseUrl, path, `${host}:${port}`);
        expect({ path, status: res.status }).toEqual({ path, status: 200 });
      }
    });
  }

  it("serves a loopback Host without a port", async () => {
    const res = await getWithHost(server.baseUrl, "/api/health", "localhost");
    expect(res.status).toBe(200);
  });
});
