/**
 * Tests for the router's loopback `Host` allowlist, the DNS-rebinding guard: a hostile page that
 * points its own name at 127.0.0.1 reaches the bridge with that name in `Host`, and must be refused
 * on every surface (API routes, static files) before any handler runs.
 *
 * @see https://www.rfc-editor.org/rfc/rfc9110#name-host-and-authority (Host carries host[:port])
 * @see https://en.wikipedia.org/wiki/DNS_rebinding
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerApiRoutes } from "../../src/http/api.js";
import { Router } from "../../src/http/router.js";
import { getWithHost, listen, type RunningServer } from "./helpers.js";

let staticDir: string;
let server: RunningServer;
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
  registerApiRoutes(router, { ready: () => Promise.resolve({ outcome: "unknown-session" as const, message: "not under test" }), replyToken: () => ({ token: null, handoff: null }), say: () => "sent", run: "r_test01" });
  router.serveStatic(staticDir);
  server = await listen(router);
  port = new URL(server.baseUrl).port;
});

afterEach(async () => {
  await server.close();
});

const PATHS = ["/api/health", "/index.html"] as const;

describe("loopback Host allowlist (DNS-rebinding guard)", () => {
  for (const path of PATHS) {
    it(`refuses ${path} for a foreign Host with 403`, async () => {
      const res = await getWithHost(server.baseUrl, path, "evil.example");
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toEqual({ error: "host not allowed" });
    });
  }

  it("refuses a foreign Host that carries a loopback port", async () => {
    const res = await getWithHost(server.baseUrl, "/api/health", `evil.example:${port}`);
    expect(res.status).toBe(403);
  });

  it("refuses a name that merely starts with an allowed host", async () => {
    const res = await getWithHost(server.baseUrl, "/api/health", "localhost.evil.example");
    expect(res.status).toBe(403);
  });

  it("refuses a request with no Host header", async () => {
    const res = await getWithHost(server.baseUrl, "/api/health", null);
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "host not allowed" });
  });

  it("serves 127.0.0.1:<port>", async () => {
    for (const path of PATHS) {
      const res = await getWithHost(server.baseUrl, path, `127.0.0.1:${port}`);
      expect({ path, status: res.status }).toEqual({ path, status: 200 });
    }
  });

  // The bridge is addressed as 127.0.0.1 everywhere it is opened; the other loopback names would
  // let a page the user trusts as "localhost" speak to it as a same-host peer.
  for (const host of ["localhost", "[::1]"]) {
    for (const withPort of [true, false]) {
      const value = withPort ? `${host}:${port}` : host;
      it(`refuses Host ${value}`, async () => {
        for (const path of PATHS) {
          const res = await getWithHost(server.baseUrl, path, value);
          expect({ path, status: res.status }).toEqual({ path, status: 403 });
          expect(JSON.parse(res.body)).toEqual({ error: "host not allowed" });
        }
      });
    }
  }

  it("serves 127.0.0.1 without a port", async () => {
    const res = await getWithHost(server.baseUrl, "/api/health", "127.0.0.1");
    expect(res.status).toBe(200);
  });
});
