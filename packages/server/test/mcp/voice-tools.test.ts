/**
 * UAT for the `say` MCP server, acting as the host: the real server process (the run's bundle of
 * it, see `test/support/server-build.ts`) is spawned over stdio and driven with the MCP SDK
 * client, with a fake HTTP server standing in for the Agent Vox bridge.
 *
 * @see https://modelcontextprotocol.io/docs/concepts/tools
 * @see https://code.claude.com/docs/en/env-vars (CLAUDE_CODE_SESSION_ID)
 */
import { spawn } from "node:child_process";
import { own } from "../support/owned-children.js";
import { randomUUID } from "node:crypto";
import { Router, sendJson } from "../../src/http/router.js";
import { parseBody, registerLocalPost } from "../../src/http/api.js";
import { z } from "zod";
import { registerShellRoutes } from "../../src/http/shell-api.js";
import { ShellAgentAdapter } from "../../src/shell/adapter.js";
import { listenPrivately } from "../http/helpers.js";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SAY_EMPTY_MESSAGE,
  SAY_MAX_CHARS,
  SAY_RESULT_TEXT,
  SAY_TOKEN_BUDGET,
  sayTooLongMessage,
  sayTooManyTokensMessage,
  estimateSayTokens,
} from "@agtvox/contracts";
import {
  DIGITS_AT_CAP,
  ENGLISH_AT_CAP,
  MIXED_AT_BUDGET,
  MIXED_ONE_OVER_BUDGET,
  PUNCTUATION_AT_CAP,
} from "../say-texts.js";
import { bridgeTargetFromEnv, callBridge } from "../../src/mcp/voice-tools.js";
import { readPackageVersion } from "../../src/package-version.js";
import { INVALID_PORT_CASES, PORT_REFUSALS, VALID_PORT_CASES } from "../vox-port-cases.js";
import { MCP_BUNDLE } from "../support/server-build.js";
import { privateHome } from "../support/private-home.js";

/**
 * A scratch working directory: the processes run away from the repository, so a `.env` kept
 * somewhere above the checkout (a developer's own keys) is never picked up by the configuration
 * lines `doctor` adds.
 */
const SCRATCH_CWD = mkdtempSync(join(tmpdir(), "vox-cli-cwd-"));
let TEST_HOME: string;
beforeEach(() => {
  TEST_HOME = privateHome();
  mkdirSync(join(TEST_HOME, ".agentvox", "run"), { recursive: true, mode: 0o700 });
});

interface RecordedRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly body: unknown;
}

interface FakeBridge {
  readonly port: number;
  readonly requests: RecordedRequest[];
  readonly close: () => Promise<void>;
}

/**
 * Starts a fake bridge that records requests and answers with `status`; a 200 answer carries
 * `body` (by default the `sent` outcome).
 */
async function startFakeBridge(status = 200, body?: unknown, validationStatus = status): Promise<FakeBridge> {
  // A refusal answers with the body a test gives it, or a generic error.
  const answer = body ?? (status === 200 ? { ok: true, outcome: "sent" } : { error: "nope" });
  const requests: RecordedRequest[] = [];
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      // A GET (the doctor's snapshot poll) has no body.
      requests.push({
        method: req.method,
        url: req.url,
        body: text === "" ? null : (JSON.parse(text) as unknown),
      });
      if (req.url === "/api/tools/listen/validate" && validationStatus === 0) {
        res.destroy();
        return;
      }
      res.writeHead(req.url === "/api/health" ? 200 : req.url === "/api/tools/listen/validate" ? validationStatus : status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    });
  };
  const server: Server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const socket = createServer(handle);
  await new Promise<void>((resolve) => socket.listen(join(TEST_HOME, ".agentvox", "run", `${String(port)}.sock`), resolve));
  return {
    port,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => { socket.closeAllConnections(); socket.close(() => { resolve(); }); });
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

/** A port with nothing listening on it. */
async function closedPort(): Promise<number> {
  const bridge = await startFakeBridge();
  await bridge.close();
  return bridge.port;
}

const clients: Client[] = [];
const bridges: FakeBridge[] = [];

async function connectHost(env: Record<string, string>): Promise<Client> {
  const client = new Client({ name: "uat-host", version: "0.0.0" }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_BUNDLE],
    cwd: SCRATCH_CWD,
    env: { HOME: TEST_HOME, ...env },
    stderr: "pipe",
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}

async function withBridge(status = 200, body?: unknown, validationStatus = status): Promise<FakeBridge> {
  const bridge = await startFakeBridge(status, body, validationStatus);
  bridges.push(bridge);
  return bridge;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as { type: string; text: string }[];
  return content.map((c) => c.text).join("\n");
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(bridges.splice(0).map((b) => b.close()));
});

describe("vox MCP server", () => {
  it("rings on the private socket for the invoking session and offers no session override", async () => {
    const bridge = await withBridge(200, { ok: true, message: "Ringing. Press Start call." });
    const client = await connectHost({ VOX_PORT: String(bridge.port), CLAUDE_CODE_SESSION_ID: "ring-session" });
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "ring")?.inputSchema).toMatchObject({ properties: {}, additionalProperties: false });
    const result = await client.callTool({ name: "ring", arguments: {} });
    expect(result.isError).toBe(false);
    expect(textOf(result)).toBe("Ringing. Press Start call.");
    expect(bridge.requests).toEqual([{ method: "POST", url: "/api/tools/ring", body: { sessionId: "ring-session" } }]);
  });
  it.each(["say", "doctor"])("%s never reaches a TCP-only bridge", async (tool) => {
    const bridge = await withBridge();
    const client = await connectHost({ VOX_PORT: String(bridge.port), HOME: privateHome() });
    const result = await client.callTool({ name: tool, arguments: tool === "say" ? { text: "hello" } : {} });
    expect(textOf(result)).toMatch(/not running/i);
    expect(bridge.requests).toEqual([]);
  });
  it("identifies itself with the package.json version and lists the agent tools", async () => {
    const client = await connectHost({ VOX_PORT: "1" });

    expect(client.getServerVersion()).toEqual({ name: "vox", version: readPackageVersion() });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["say", "listen", "doctor", "ring", "ready"]);
    const say = tools.find((t) => t.name === "say");
    expect(say?.description).toContain(
      "as short as you can while giving them what they need to understand and decide, at most six sentences",
    );
    expect(say?.description).toContain("explained aloud");
    expect(say?.description).toContain("For shell replies, pass the shell session ID");
    expect(say?.description).not.toContain("judicious");
    expect(say?.description).not.toContain("one or two short sentences");
    expect(say?.description).toContain("never for code, JSON, lists or long text");
    const schema = JSON.stringify(say?.inputSchema);
    expect(schema).toContain('"maxLength":900');
    expect(client.getServerCapabilities()?.experimental).toBeUndefined();
  });

  it("bug: say advertises the Claude reply token as a requirement for shell replies", async () => {
    const port = await closedPort();
    const host = await connectHost({ VOX_PORT: String(port) });
    const say = (await host.listTools()).tools.find((tool) => tool.name === "say");
    expect(say?.inputSchema.properties?.["replyToken"]).toMatchObject({
      description: expect.stringMatching(/^For Claude replies.*Shell replies use session and requestId\./) as unknown,
    });
    expect(say?.inputSchema.required).toEqual(["text"]);
  }, 15_000);

  it("listen sends its session and returns distinct speakers", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    const claimId = randomUUID();
    const deliveryId = randomUUID();
    const bridge = await withBridge(200, { outcome: "request", deliveryId, expiresAt: Date.now() + 10_000, request: { id: "r1", exchange: [{ speaker: "voice", text: "Context" }, { speaker: "user", text: "Please help" }] } });
    const client = await connectHost({ VOX_PORT: String(bridge.port) });
    const result = await client.callTool({ name: "listen", arguments: { session: id, timeout: 0, claimId } });
    expect(textOf(result)).toBe("Request: r1\nVoice model: Context\nUser: Please help");
    expect(bridge.requests).toContainEqual({ method: "POST", url: "/api/tools/listen", body: { sessionId: id, timeout: 0, claimId } });
    expect(bridge.requests).toContainEqual({ method: "POST", url: "/api/tools/listen/validate", body: { sessionId: id, deliveryId } });
    expect(result.structuredContent).toMatchObject({ outcome: "request", deliveryId, request: { id: "r1" } });
  }, 15_000);

  it("listen says when a request carries on an earlier one", async () => {
    const bridge = await withBridge(200, { outcome: "request", deliveryId: randomUUID(), expiresAt: Date.now() + 10_000,
      request: { id: "r2", exchange: [{ speaker: "user", text: "from yesterday" }], continues: { requestId: "r1", earlierWords: "Delete the draft", words: "from yesterday" } } });
    const client = await connectHost({ VOX_PORT: String(bridge.port) });
    const result = await client.callTool({ name: "listen", arguments: { session: randomUUID(), timeout: 0 } });
    expect(textOf(result)).toMatch(/^Request: r2\nUser: from yesterday\nNote: The words "from yesterday" carry on the user's earlier request r1 \("Delete the draft"\), /u);
    expect(result.structuredContent).toMatchObject({ request: { continues: { requestId: "r1", words: "from yesterday" } } });
  }, 15_000);

  it("bug: a reset after listen headers loses the structured MCP transport outcome", async () => {
    const id = randomUUID();
    const port = await closedPort();
    const router = new Router();
    router.on("POST", "/api/tools/listen", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": 50 });
      res.write("{", () => { res.destroy(); });
    });
    const socket = await listenPrivately(router, TEST_HOME, port);
    try {
      const host = await connectHost({ VOX_PORT: String(port), VOX_SESSION: id });
      expect(await host.callTool({ name: "listen", arguments: { timeout: 0 } }))
        .toMatchObject({ isError: true, structuredContent: { outcome: "bridge-unavailable" } });
    } finally {
      await socket.close();
    }
  }, 15_000);

  it.each(["x".repeat(65), "😀".repeat(65)])("bug: an over-limit MCP reply token falls through to missing bridge", async (replyToken) => {
    const port = await closedPort();
    const host = await connectHost({ VOX_PORT: String(port) });
    expect(await host.callTool({ name: "say", arguments: { text: "Done.", replyToken } })).toMatchObject({ isError: true });
  }, 15_000);

  it("listen reports timeout and a wrong session distinctly", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    const timedOut = await withBridge(200, { outcome: "timeout" });
    const first = await connectHost({ VOX_PORT: String(timedOut.port) });
    const timeout = await first.callTool({ name: "listen", arguments: { session: id, timeout: 0 } });
    expect(textOf(timeout)).toBe("Timed out waiting for a spoken request.");
    expect(timeout.structuredContent).toEqual({ outcome: "timeout" });
    const wrong = await withBridge(409, { outcome: "wrong-session" });
    const second = await connectHost({ VOX_PORT: String(wrong.port) });
    const result = await second.callTool({ name: "listen", arguments: { session: id, timeout: 0 } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("wrong or ended shell session");
  }, 15_000);

  it("listen uses VOX_SESSION when the tool omits the session", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    const bridge = await withBridge(200, { outcome: "timeout" });
    const client = await connectHost({ VOX_PORT: String(bridge.port), VOX_SESSION: id });
    expect(textOf(await client.callTool({ name: "listen", arguments: { timeout: 0 } }))).toBe("Timed out waiting for a spoken request.");
    expect(bridge.requests[0]?.body).toMatchObject({ sessionId: id, timeout: 0, claimId: expect.any(String) as unknown });
  });

  it("bug: cancelling an MCP listen leaves the private socket armed to consume the next request", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    const adapter = new ShellAgentAdapter(id);
    const router = new Router();
    registerShellRoutes(router, {
      start: () => Promise.resolve(null), end: () => null,
      startResult: () => null,
      listen: (...args) => adapter.listen(...args),
      validateDelivery: (session, deliveryId) => !adapter.matches(session) ? "wrong-session" : adapter.validateDelivery(deliveryId) ? "current" : "delivery-expired",
      beginOutput: (session, deliveryId) => !adapter.matches(session) ? "wrong-session" : adapter.beginOutput(deliveryId) ? "current" : "delivery-expired",
      confirmOutput: (deliveryId) => { adapter.confirmOutput(deliveryId); },
      status: () => null, mint: () => Promise.resolve(null),
    });
    const port = await closedPort();
    const socket = await listenPrivately(router, TEST_HOME, port);
    try {
      const host = await connectHost({ VOX_PORT: String(port), VOX_SESSION: id });
      const abort = new AbortController();
      const pending = host.callTool({ name: "listen" }, undefined, { signal: abort.signal });
      void pending.catch(() => undefined);
      await expect.poll(() => adapter.waiting, { timeout: 5000 }).toBe(true);
      abort.abort();
      await expect(pending).rejects.toThrow();
      await expect.poll(() => adapter.waiting).toBe(false);
      await adapter.post({ id: "next", exchange: [{ speaker: "user", text: "Next request" }] });
      const result = await host.callTool({ name: "listen", arguments: { timeout: 0 } });
      expect(result.structuredContent).toMatchObject({ outcome: "request", request: { id: "next" } });
      await expect.poll(() => adapter.deliveryStatus("next")).toBe("handed-off");
    } finally {
      adapter.close();
      await socket.close();
    }
  }, 15_000);

  it.each([[410, "delivery-expired"], [409, "wrong-session"], [0, "bridge-unavailable"]] as const)(
    "bug: MCP collapses validation HTTP %s to one delivery error",
    async (status, outcome) => {
      const id = randomUUID();
      const bridge = await withBridge(200, { outcome: "request", deliveryId: randomUUID(),
        expiresAt: Date.now() + 10_000, request: { id: "hidden", exchange: [] } }, status);
      const host = await connectHost({ VOX_PORT: String(bridge.port), VOX_SESSION: id });
      const result = await host.callTool({ name: "listen", arguments: { timeout: 0 } });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ outcome });
    },
  );

  it("bug: MCP cancellation after bridge validation loses the request before the host receives it", async () => {
    const id = randomUUID();
    const claimId = randomUUID();
    const adapter = new ShellAgentAdapter(id);
    const router = new Router();
    registerShellRoutes(router, {
      start: () => Promise.resolve(null), end: () => null,
      startResult: () => null,
      listen: (...args) => adapter.listen(...args),
      validateDelivery: (_session, delivery) => adapter.validateDelivery(delivery) ? "current" : "delivery-expired",
      beginOutput: (_session, delivery) => adapter.beginOutput(delivery) ? "current" : "delivery-expired",
      confirmOutput: (deliveryId) => { adapter.confirmOutput(deliveryId); },
      status: () => null, mint: () => Promise.resolve(null),
    });
    // Lose the first validation response so cancellation cannot race past the output fence.
    let holdValidation = true;
    const delivery = z.object({ deliveryId: z.uuidv4() });
    registerLocalPost(router, "/api/tools/listen/validate", async (res, ctx) => {
      const parsed = await parseBody(delivery, res, ctx);
      if (!parsed.ok) return;
      const current = adapter.validateDelivery(parsed.value.deliveryId);
      if (holdValidation) {
        holdValidation = false;
        return;
      }
      sendJson(res, current ? 200 : 410, { outcome: current ? "current" : "delivery-expired" });
    }, { socketOnly: true });
    const port = await closedPort();
    const socket = await listenPrivately(router, TEST_HOME, port);
    try {
      const abort = new AbortController();
      const offer = vi.fn(() => { abort.abort(); });
      adapter.events.subscribe((event) => { if (event.kind === "request.offered") offer(); });
      const request = { id: "lost-result", exchange: [{ speaker: "user" as const, text: "Retry me" }] };
      await adapter.post(request);
      const host = await connectHost({ VOX_PORT: String(port), VOX_SESSION: id });
      await expect(host.callTool({ name: "listen", arguments: { timeout: 0, claimId } }, undefined, { signal: abort.signal })).rejects.toThrow();
      expect(offer).toHaveBeenCalledOnce();
      expect(adapter.deliveryStatus(request.id)).toBe("uncertain");
      expect((await host.callTool({ name: "listen", arguments: { timeout: 0, claimId } })).structuredContent).toMatchObject({ outcome: "request", request });
      expect(offer).toHaveBeenCalledOnce();
    } finally {
      adapter.close();
      await socket.close();
    }
  }, 15_000);

  it("bug: stdin EOF leaves an MCP listen armed on the bridge", async () => {
    const id = randomUUID();
    const adapter = new ShellAgentAdapter(id);
    const router = new Router();
    registerShellRoutes(router, {
      start: () => Promise.resolve(null), end: () => null,
      startResult: () => null,
      listen: (...args) => adapter.listen(...args),
      validateDelivery: () => "delivery-expired", beginOutput: () => "delivery-expired", confirmOutput: () => undefined, status: () => null, mint: () => Promise.resolve(null),
    });
    const port = await closedPort();
    const socket = await listenPrivately(router, TEST_HOME, port);
    const child = own(spawn(process.execPath, [MCP_BUNDLE], {
      cwd: SCRATCH_CWD, env: { ...process.env, HOME: TEST_HOME, VOX_PORT: String(port), VOX_SESSION: id },
      stdio: ["pipe", "ignore", "ignore"],
    }));
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1, params: { name: "listen" } }) + "\n");
      await expect.poll(() => adapter.waiting, { timeout: 5000 }).toBe(true);
      child.stdin.end();
      await expect.poll(() => adapter.waiting, { timeout: 5000 }).toBe(false);
      await expect.poll(() => child.exitCode, { timeout: 5000 }).toBe(0);
    } finally {
      adapter.close();
      await socket.close();
    }
  }, 15_000);

  it("bug: explicitly empty request IDs reach legacy say", async () => {
    const bridge = await withBridge();
    const host = await connectHost({ VOX_PORT: String(bridge.port) });
    expect((await host.callTool({ name: "say", arguments: { text: "Done.", requestId: "" } })).isError).toBe(true);
    expect(bridge.requests).toEqual([]);
  });

  it("bug: malformed VOX_SESSION bypasses MCP say validation", async () => {
    const bridge = await withBridge();
    const host = await connectHost({ VOX_PORT: String(bridge.port), VOX_SESSION: "00000000-0000-0000-0000-000000000000" });
    const result = await host.callTool({ name: "say", arguments: { text: "Done.", requestId: "r1" } });
    expect(result.isError).toBe(true);
    expect(bridge.requests).toEqual([]);
  });

  it("say can address the shell session explicitly", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    const bridge = await withBridge();
    const client = await connectHost({ VOX_PORT: String(bridge.port) });
    expect(textOf(await client.callTool({ name: "say", arguments: { text: "Done.", session: id, requestId: "r1" } }))).toBe(SAY_RESULT_TEXT.sent);
    expect(bridge.requests).toContainEqual({ method: "POST", url: "/api/tools/say", body: { text: "Done.", session: id, requestId: "r1", sessionId: null } });
  });

  it("say POSTs the text and the Claude session id to /api/tools/say", async () => {
    const bridge = await withBridge();
    const client = await connectHost({
      VOX_PORT: String(bridge.port),
      CLAUDE_CODE_SESSION_ID: "sess-42",
    });

    const result = await client.callTool({ name: "say", arguments: { text: "Tests pass." } });

    expect(result.isError).toBe(false);
    expect(textOf(result)).toBe(SAY_RESULT_TEXT.sent);
    expect(bridge.requests).toEqual([
      {
        method: "POST",
        url: "/api/tools/say",
        body: { text: "Tests pass.", sessionId: "sess-42" },
      },
    ]);
  });

  it("passes the reply token with the text, and advertises the field", async () => {
    const bridge = await withBridge();
    const client = await connectHost({ VOX_PORT: String(bridge.port), CLAUDE_CODE_SESSION_ID: "sess-42" });
    const token = `vrt_${"T".repeat(32)}`;
    const { tools } = await client.listTools();
    const say = tools.find((t) => t.name === "say");
    expect(JSON.stringify(say?.inputSchema)).toContain('"replyToken"');
    expect(say?.description).toContain("For Claude replies, pass the replyToken from the latest Agent Vox message in this conversation.");

    await client.callTool({ name: "say", arguments: { text: "Tests pass.", replyToken: token } });

    expect(bridge.requests).toEqual([
      { method: "POST", url: "/api/tools/say", body: { text: "Tests pass.", replyToken: token, sessionId: "sess-42" } },
    ]);
  });

  // @see ../../../../docs/superpowers/specs/2026-11-09-reply-token.md ("The say contract")
  it.each(["x", "😀"])("forwards a 64-code-point reply token and rejects 65 before delivery (%s)", async (point) => {
    const bridge = await withBridge();
    const client = await connectHost({ VOX_PORT: String(bridge.port), CLAUDE_CODE_SESSION_ID: "sess-42" });
    const replyToken = point.repeat(64);

    const accepted = await client.callTool({ name: "say", arguments: { text: "Hi.", replyToken } });
    const refused = await client.callTool({ name: "say", arguments: { text: "Hi.", replyToken: point.repeat(65) } });

    expect(accepted.isError).toBe(false);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("replyToken");
    expect(textOf(refused)).toContain("64");
    expect(bridge.requests).toEqual([
      { method: "POST", url: "/api/tools/say", body: { text: "Hi.", replyToken, sessionId: "sess-42" } },
    ]);
  });

  it("reads the bridge's 403 token refusal as the shared outcome text, not as an error", async () => {
    const bridge = await withBridge(403, {
      ok: false,
      outcome: "reply-token-refused",
      error: SAY_RESULT_TEXT["reply-token-refused"],
    });
    const client = await connectHost({ VOX_PORT: String(bridge.port) });
    const result = await client.callTool({ name: "say", arguments: { text: "Hi." } });
    expect(result.isError).toBe(false);
    expect(textOf(result)).toBe(SAY_RESULT_TEXT["reply-token-refused"]);
  });

  it("still reports any other 403 as a rejection", async () => {
    const bridge = await withBridge(403, { error: "cross-origin requests are not allowed" });
    const client = await connectHost({ VOX_PORT: String(bridge.port) });
    const result = await client.callTool({ name: "say", arguments: { text: "Hi." } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Agent Vox rejected the call (403)");
  });

  // One outcome per test: each starts its own server, so a loop would put three in one budget.
  it.each(["held-for-permission", "hold-full", "contains-trigger-phrase"] as const)(
    "gives the %s outcome its shared text, as a non-error",
    async (outcome) => {
      const bridge = await withBridge(200, { ok: true, outcome });
      const client = await connectHost({ VOX_PORT: String(bridge.port) });
      const result = await client.callTool({ name: "say", arguments: { text: "Hi." } });
      expect(result.isError).toBe(false);
      expect(textOf(result)).toBe(SAY_RESULT_TEXT[outcome]);
    },
  );

  it("refuses say text that holds a reply token before calling the bridge", async () => {
    const bridge = await withBridge();
    const client = await connectHost({ VOX_PORT: String(bridge.port) });
    const result = await client.callTool({ name: "say", arguments: { text: `Token vrt_${"T".repeat(32)} here.` } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("say text must not contain the reply token");
    expect(bridge.requests).toEqual([]);
  });

  it("say-no-call: tells Claude nothing was spoken without treating it as an error", async () => {
    const bridge = await withBridge(200, { ok: true, outcome: "no-live-call" });
    const client = await connectHost({ VOX_PORT: String(bridge.port) });
    const result = await client.callTool({ name: "say", arguments: { text: "Test reply." } });
    expect(result.isError).toBe(false);
    expect(textOf(result)).toBe("Not spoken: no live call could accept this reply; nobody heard it. Put your reply in the terminal.");
  });

  it("tells the shell agent to retry a temporarily refused reply", async () => {
    const expected = "Not spoken yet: the call could not accept this reply. Keep it pending and retry the same request ID and saved reply.";
    const bridge = await withBridge(503, { ok: false, outcome: "reply-unavailable", error: expected });
    const client = await connectHost({ VOX_PORT: String(bridge.port) });
    const result = await client.callTool({ name: "say", arguments: {
      session: "10000000-0000-4000-8000-000000000001", requestId: "saved-id", text: "Reply.",
    } });
    expect(result.isError).toBe(false);
    expect(textOf(result)).toBe(expected);
  });

  it("B2: tells Claude, without an error, that a call from a session the bridge is not bound to was not spoken", async () => {
    const bridge = await withBridge(200, { ok: true, outcome: "not-bound-session" });
    const client = await connectHost({
      VOX_PORT: String(bridge.port),
      CLAUDE_CODE_SESSION_ID: "sess-other",
    });

    const result = await client.callTool({ name: "say", arguments: { text: "Not my call." } });

    // The same text `vox say` prints for this outcome (MCP/CLI parity).
    expect(result.isError).toBe(false);
    expect(textOf(result)).toBe("Not spoken: Agent Vox is bound to another session; carry on in the terminal.");
  });

  it("treats an accepted call without an outcome (an older bridge) as sent", async () => {
    const bridge = await withBridge(200, { ok: true });
    const client = await connectHost({ VOX_PORT: String(bridge.port) });

    const result = await client.callTool({ name: "say", arguments: { text: "Hi." } });

    expect(result.isError).toBe(false);
    expect(textOf(result)).toBe(SAY_RESULT_TEXT.sent);
  });

  it("sends a null sessionId when Claude Code did not provide one", async () => {
    const bridge = await withBridge();
    const client = await connectHost({ VOX_PORT: String(bridge.port) });

    await client.callTool({ name: "say", arguments: { text: "Hello." } });

    expect(bridge.requests[0]?.body).toEqual({ text: "Hello.", sessionId: null });
  });

  it("returns the not-running message (not an error) when the bridge is down", async () => {
    const port = await closedPort();
    const client = await connectHost({ VOX_PORT: String(port) });

    const result = await client.callTool({ name: "say", arguments: { text: "Anyone there?" } });

    expect(result.isError).toBe(false);
    // Bug: the message named `/voice`, but the plugin's command is `/agentvox:vox`; it also did not
    // say which port it tried, which matters when VOX_PORT points somewhere else.
    expect(textOf(result)).toBe(
      `Agent Vox is not running on port ${String(port)}; start it with /agentvox:vox`,
    );
  });

  it.each(["session argument", "VOX_SESSION"])("bug: MCP say with a shell %s needs saved-reply steps when the bridge is missing", async (source) => {
    const port = await closedPort();
    const session = "10000000-0000-4000-8000-000000000001";
    const client = await connectHost({
      VOX_PORT: String(port), ...(source === "VOX_SESSION" ? { VOX_SESSION: session } : {}),
    });
    const result = await client.callTool({ name: "say", arguments: {
      text: "The release is ready.", requestId: "saved-id", ...(source === "session argument" ? { session } : {}),
    } });
    expect(result.isError).toBe(false);
    expect(textOf(result)).toBe(
      `Agent Vox is not running on port ${String(port)}. Give the reply in the terminal and keep it pending. If the session returns, retry the same request ID and saved reply. See steps 5 and 6 of the voice-shell-session skill.`,
    );
  });

  it("reports an error result when the bridge rejects the call", async () => {
    const bridge = await withBridge(400);
    const client = await connectHost({ VOX_PORT: String(bridge.port) });

    const result = await client.callTool({ name: "say", arguments: { text: "Hi." } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('Agent Vox rejected the call (400): {"error":"nope"}');
  });

  /**
   * MCP/CLI parity: the tool refuses what `vox say` refuses, with the same wording. Lengths are
   * trimmed text in Unicode code points, as JSON Schema's maxLength and zod's `.max()` count.
   *
   * @see https://json-schema.org/draft/2020-12/json-schema-validation#section-6.3.1
   */
  it.each([
    ["ASCII", "x".repeat(SAY_MAX_CHARS + 1), SAY_MAX_CHARS + 1],
    ["emoji", "😀".repeat(SAY_MAX_CHARS + 1), SAY_MAX_CHARS + 1],
    ["accented letters", "é".repeat(SAY_MAX_CHARS + 2), SAY_MAX_CHARS + 2],
  ])(
    "rejects over-long say text with the shared wording, without calling the bridge: %s",
    async (_label, text, length) => {
      const bridge = await withBridge();
      const client = await connectHost({ VOX_PORT: String(bridge.port) });

      const result = await client.callTool({ name: "say", arguments: { text } });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(sayTooLongMessage(length));
      expect(bridge.requests).toEqual([]);
    },
  );

  it.each(["\uFFFD", "\0"])("counts the replacement character or NUL at the cap: %j", async (character) => {
    const bridge = await withBridge();
    const client = await connectHost({ VOX_PORT: String(bridge.port) });
    const text = "Before \\0" + character + " after.";

    expect((await client.callTool({ name: "say", arguments: { text } })).isError).toBe(false);
    expect(bridge.requests[0]?.body).toEqual({ text, sessionId: null });

    const tooLong = await client.callTool({ name: "say", arguments: { text: ENGLISH_AT_CAP + character } });
    expect(tooLong.isError).toBe(true);
    expect(JSON.stringify(tooLong)).toContain("say text is 901 characters; the limit is 900");
    expect(bridge.requests).toHaveLength(1);
  });

  it.each([
    ["ordinary English", ENGLISH_AT_CAP],
    ["nonbreaking space padding", `\u00a0${ENGLISH_AT_CAP}\u00a0`],
    ["English after a Unicode byte-order mark", `\uFEFF${ENGLISH_AT_CAP}`],
  ])("sends text at the character cap to the bridge: %s", async (_label, text) => {
    const bridge = await withBridge();
    const client = await connectHost({ VOX_PORT: String(bridge.port) });

    const result = await client.callTool({ name: "say", arguments: { text } });

    expect(result.isError).toBe(false);
    expect(bridge.requests[0]?.body).toEqual({ text: ENGLISH_AT_CAP, sessionId: null });
  });

  /**
   * Bug: the voice model refuses a context append over 500 tokens, but `say` counted characters,
   * so text that tokenizes badly was reported as sent and then dropped. The tool refuses it up
   * front with the shared wording, exactly as `vox say` does (see `test/cli/vox.test.ts`).
   */
  describe("the voice model's append limit", () => {
    it.each([
      ["punctuation", PUNCTUATION_AT_CAP],
      ["digits", DIGITS_AT_CAP],
      ["emoji", "😀".repeat(SAY_MAX_CHARS)],
    ])("refuses 900 characters of %s, telling the agent to shorten it, without calling the bridge", async (_label, text) => {
      const bridge = await withBridge();
      const client = await connectHost({ VOX_PORT: String(bridge.port) });

      const result = await client.callTool({ name: "say", arguments: { text } });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(sayTooManyTokensMessage(estimateSayTokens(text)));
      expect(bridge.requests).toEqual([]);
    });

    it("accepts a mixed text at the budget and refuses it one token over", async () => {
      const bridge = await withBridge();
      const client = await connectHost({ VOX_PORT: String(bridge.port) });

      const atBudget = await client.callTool({ name: "say", arguments: { text: MIXED_AT_BUDGET } });
      const over = await client.callTool({ name: "say", arguments: { text: MIXED_ONE_OVER_BUDGET } });

      expect(atBudget.isError).toBe(false);
      expect(over.isError).toBe(true);
      expect(textOf(over)).toContain(sayTooManyTokensMessage(SAY_TOKEN_BUDGET + 1));
      expect(bridge.requests).toHaveLength(1);
    });
  });

  it.each(["  \n", "\u00a0\u00a0"])("rejects whitespace-only say text %j with the shared wording", async (text) => {
    const bridge = await withBridge();
    const client = await connectHost({ VOX_PORT: String(bridge.port) });

    const result = await client.callTool({ name: "say", arguments: { text } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(SAY_EMPTY_MESSAGE);
    expect(bridge.requests).toEqual([]);
  });

  it("refuses the retired present tool without calling the bridge", async () => {
    const bridge = await withBridge();
    const client = await connectHost({ VOX_PORT: String(bridge.port) });

    const result = await client
      .callTool({ name: "present", arguments: { title: "T", summary: "S", markdown: "# Hi" } })
      .catch((e: unknown) => e);

    const failed = result instanceof Error || (result as { isError?: boolean }).isError === true;
    expect(failed).toBe(true);
    expect(bridge.requests).toEqual([]);
  });
});

/**
 * The `doctor` tool: the MCP twin of `vox doctor`. It polls the bridge's surface snapshot as a
 * `launcher` and answers with the same report text the CLI prints (their parity is pinned in
 * `test/cli/doctor-parity.test.ts`); an absent or invalid bridge is an error result, not a stack.
 */
describe("vox MCP server: doctor", () => {
  const IDLE_SNAPSHOT = {
    run: "run-test-1",
    rev: 12,
    state: {
      call: { phase: "idle", media: null, placement: null },
      muted: false,
      session: null,
      agent: { requests: [], lastEnded: null },
      permission: null,
      features: { remoteLinks: false, voice: { missing: [] } },
    },
    answers: [],
  };

  it("takes no arguments: its input schema is an empty object that allows nothing else", async () => {
    const client = await connectHost({ VOX_PORT: "1" });

    const { tools } = await client.listTools();
    const doctor = tools.find((t) => t.name === "doctor");
    expect(doctor?.inputSchema).toMatchObject({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
  });

  it("polls the snapshot as a cli launcher and returns the report as a non-error result", async () => {
    const bridge = await withBridge(200, IDLE_SNAPSHOT);
    const client = await connectHost({ VOX_PORT: String(bridge.port) });

    const result = await client.callTool({ name: "doctor", arguments: {} });

    expect(result.isError).toBe(false);
    expect(textOf(result)).toBe(
      // This fake bridge answers every path with the snapshot, so /api/health reports no version.
      `Agent Vox bridge on port ${String(bridge.port)}\n` +
        `Listeners: private socket ~/.agentvox/run/${String(bridge.port)}.sock; TCP listener status is unknown\n` +
        `Run: run-test-1, revision 12\nVersion: unknown (this vox ${readPackageVersion()})\n` +
        "Call: idle\nSession: not bound\n" +
        "Requests in flight: none\nPermission: none pending\nRemote links: not configured",
    );
    // One poll of the snapshot, plus the read of the bridge's version.
    const polls = bridge.requests.filter(
      (r) => r.url?.startsWith("/api/surface/snapshot") === true,
    );
    expect(polls).toHaveLength(1);
    expect(bridge.requests.map((r) => r.method)).toEqual(["GET", "GET", "GET"]);
    expect(bridge.requests.some((r) => r.url === "/api/health")).toBe(true);
    const url = new URL(polls[0]?.url ?? "", "http://127.0.0.1");
    expect(url.pathname).toBe("/api/surface/snapshot");
    expect(url.searchParams.get("host")).toBe("cli");
    expect(url.searchParams.get("role")).toBe("launcher");
    expect(url.searchParams.get("surfaceId")).toBeTruthy();
  });

  it("returns the not-running message as an error result when no bridge answers", async () => {
    const port = await closedPort();
    const client = await connectHost({ VOX_PORT: String(port) });

    const result = await client.callTool({ name: "doctor", arguments: {} });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `Agent Vox is not running on port ${String(port)}; start it with /agentvox:vox`,
    );
    expect(textOf(result)).not.toContain("Phone link signing:");
  });

  it("returns an error result, not a stack, for an answer that is not a state snapshot", async () => {
    const bridge = await withBridge(200, { run: "run-test-1", rev: 12, answers: [] });
    const client = await connectHost({ VOX_PORT: String(bridge.port) });

    const result = await client.callTool({ name: "doctor", arguments: {} });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Agent Vox's answer was not a state snapshot");
    expect(textOf(result)).not.toContain("    at ");
  });

  it("refuses an argument the schema does not have", async () => {
    const bridge = await withBridge(200, IDLE_SNAPSHOT);
    const client = await connectHost({ VOX_PORT: String(bridge.port) });

    const outcome = await client.callTool({ name: "doctor", arguments: { verbose: true } }).then(
      (r) => ({ isError: r.isError === true }),
      () => ({ isError: true }),
    );

    expect(outcome.isError).toBe(true);
    expect(bridge.requests).toEqual([]);
  });
});

describe("vox MCP server with an invalid VOX_PORT", () => {
  // Regression: a set but invalid VOX_PORT fell back to 7331, so a spoken reply could land in the
  // default bridge's live call. Both tools now return the same refusal the CLI prints, as an error,
  // and nothing is sent anywhere.
  it.each([
    ["abc", "VOX_PORT has characters other than digits. Use a whole number from 1 to 65535, or unset it to use 7331."],
    ["65536", "VOX_PORT is outside 1 to 65535. Use a whole number from 1 to 65535, or unset it to use 7331."],
  ])("answers say and doctor with a tool error for VOX_PORT=%s", async (value, message) => {
    const bridge = await withBridge();
    const client = await connectHost({ VOX_PORT: value, VOX_TEST_DEFAULT_PORT_BLOCKED: "1" });
    const say = await client.callTool({ name: "say", arguments: { text: "hello" } });
    expect(say.isError).toBe(true);
    expect(textOf(say)).toBe(message);
    const doctor = await client.callTool({ name: "doctor", arguments: {} });
    expect(doctor.isError).toBe(true);
    expect(textOf(doctor)).toBe(message);
    expect(bridge.requests).toEqual([]);
  });

  it("still lists its tools, so the host can start it and the tools can explain", async () => {
    const client = await connectHost({ VOX_PORT: "abc", VOX_TEST_DEFAULT_PORT_BLOCKED: "1" });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["say", "listen", "doctor", "ring", "ready"]);
  });
});

describe("the shared VOX_PORT table through the MCP tools' own target and call", () => {
  // Every refused value yields a target that carries the shared refusal, and callBridge answers
  // with it as an error without making any request.
  it.each(INVALID_PORT_CASES)("refuses $value ($problem) without a request", async ({ value, problem }) => {
    const target = bridgeTargetFromEnv({ VOX_PORT: value });
    expect(target.portRefusal).toBe(PORT_REFUSALS[problem]);
    const fetchSpy = vi.fn<typeof fetch>();
    const result = await callBridge("say", { text: "hello" }, target, fetchSpy);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(PORT_REFUSALS[problem]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(VALID_PORT_CASES)("accepts $value as port $port", ({ value, port }) => {
    const target = bridgeTargetFromEnv(value === undefined ? {} : { VOX_PORT: value });
    expect(target.port).toBe(port);
    expect(target.portRefusal).toBeUndefined();
  });
});
