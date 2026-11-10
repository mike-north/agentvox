/**
 * The terminal's old state and control routes are gone from the assembled bridge: a real
 * {@link AgentVoxServer} answers each with 404, `AgentVoxServer.bind` no longer exists, and what
 * replaced them (the snapshot, the surface commands) still passes the Host and Origin guards,
 * while `GET /api/health` and `POST /api/tools/say` are unchanged.
 *
 * Expected behavior follows the plan's Task 23: surfaces use the surface contract only, so a
 * stale caller gets a plain 404 and the bridge keeps no second model of state or control.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 23)
 */
import { request } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import { SURFACE_SNAPSHOT_PATH } from "../../src/http/surface-polling.js";
import { readPackageVersion } from "../../src/package-version.js";
import { AgentVoxServer } from "../../src/server.js";
import { getWithHost, postJson } from "./helpers.js";
import { privateHome } from "../support/private-home.js";

let server: AgentVoxServer;
let base: string;

beforeEach(async () => {
  server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
    publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
    home: privateHome(),
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
  });
  base = `http://127.0.0.1:${String(await server.listen())}`;
});

afterEach(async () => {
  await server.close();
});

const SNAPSHOT_QUERY = "host=cli&role=launcher&surfaceId=diagnostic";

/** POSTs a command-shaped body with an explicit Host header (fetch always derives its own). */
function postWithHost(path: string, host: string): Promise<number> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, method: "POST", setHost: false, headers: { host, "content-type": "application/json" } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end("{}");
  });
}

describe("retired terminal state and control routes, on the assembled bridge", () => {
  const RETIRED: readonly (readonly [string, string])[] = [
    ["GET", "/api/state"],
    ["POST", "/api/voice/mute"],
    ["POST", "/api/voice/end"],
    ["POST", "/api/page/focus"],
    ["POST", "/api/bind"],
  ];

  it.each(RETIRED)("answers %s %s with 404", async (method, path) => {
    const res = await fetch(`${base}${path}`, {
      method,
      ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
    });
    expect(res.status).toBe(404);
  });

  it("no longer has AgentVoxServer.bind, which only the retired bind route called", () => {
    expect((server as unknown as Record<string, unknown>)["bind"]).toBeUndefined();
    expect(typeof server.bindSession).toBe("function");
  });
});

describe("what replaced them", () => {
  it("serves the snapshot as the diagnostic read of the live bridge", async () => {
    const res = await fetch(`${base}${SURFACE_SNAPSHOT_PATH}?${SNAPSHOT_QUERY}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
        run: server.stateStore.run,
        rev: 0,
        // A client that did not ask for the state extensions gets the call without them.
        state: { ...server.stateStore.state, call: { phase: "idle", media: null, placement: null } },
        answers: [],
      });
  });

  it("refuses the snapshot to a foreign Host and to a cross-site page", async () => {
    expect((await getWithHost(base, `${SURFACE_SNAPSHOT_PATH}?${SNAPSHOT_QUERY}`, "evil.example")).status).toBe(403);
    const res = await fetch(`${base}${SURFACE_SNAPSHOT_PATH}?${SNAPSHOT_QUERY}`, { headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
  });

  it("refuses the command route to a foreign Host and to a cross-site page", async () => {
    expect(await postWithHost(SURFACE_COMMANDS_PATH, "evil.example")).toBe(403);
    const res = await postJson(`${base}${SURFACE_COMMANDS_PATH}`, {}, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });
});

describe("routes that stay", () => {
  it("answers GET /api/health with ok, this package's version and the run its state names, which doctor reads", async () => {
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, version: readPackageVersion(), run: server.stateStore.run });
  });

  it("answers POST /api/tools/say unchanged", async () => {
    const res = await postJson(`${base}/api/tools/say`, { text: "Done." });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true });
  });
});
