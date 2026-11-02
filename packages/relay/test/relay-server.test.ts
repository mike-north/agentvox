/**
 * Integration: a fake bridge over a real WebSocket and a fake page over real HTTP, both
 * against the relay listening on a loopback port. Exercises registration, forwarding of the
 * SDP handshake, the event stream, code expiry, and the "no key, no audio" boundary (the relay
 * only ever passes JSON control frames).
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { BRIDGE_WS_PATH, createRelayServer, type RelayServer } from "../src/server.js";
import {
  SESSION_CODE_HEADER,
  isRelayToBridgeMessage,
  type BridgeToRelayMessage,
  type RelayToBridgeMessage,
} from "../src/protocol.js";

const CODE = "ABCDEFGH";

let relay: RelayServer;
let base: string;
let staticDir: string;

/** Minimal stand-in for the laptop bridge: connects, says hello, answers forwarded requests. */
class FakeBridge {
  readonly ws: WebSocket;
  readonly received: RelayToBridgeMessage[] = [];
  readonly #waiters: ((m: RelayToBridgeMessage) => void)[] = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (data) => {
      const text = Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.from(data as ArrayBuffer).toString("utf8");
      const parsed = JSON.parse(text) as unknown;
      if (!isRelayToBridgeMessage(parsed)) throw new Error(`unexpected frame ${text}`);
      this.received.push(parsed);
      const w = this.#waiters.shift();
      if (w) w(parsed);
    });
  }

  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.ws.once("open", resolve);
      this.ws.once("error", reject);
    });
  }

  send(message: BridgeToRelayMessage): void {
    this.ws.send(JSON.stringify(message));
  }

  next(): Promise<RelayToBridgeMessage> {
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  async hello(code = CODE): Promise<RelayToBridgeMessage> {
    await this.open();
    const reply = this.next();
    this.send({ type: "hello", role: "bridge", code });
    return reply;
  }

  closed(): Promise<number> {
    return new Promise((resolve) => this.ws.once("close", (c) => { resolve(c); }));
  }
}

async function readSse(res: Response, count: number): Promise<unknown[]> {
  if (!res.body) throw new Error("no body");
  const decoder = new TextDecoder();
  let buffer = "";
  const events: unknown[] = [];
  // undici bodies are async-iterable; breaking out of the loop cancels the stream.
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const data = frame
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => l.slice(6))
        .join("\n");
      if (data) events.push(JSON.parse(data));
    }
    if (events.length >= count) break;
  }
  return events;
}

beforeEach(async () => {
  staticDir = await mkdtemp(join(tmpdir(), "relay-static-"));
  await writeFile(join(staticDir, "index.html"), "<html>companion</html>");
  relay = createRelayServer({
    staticDir,
    publicOrigin: "https://relay.test",
    sessionTtlMs: 60_000,
    requestTimeoutMs: 500,
    heartbeatMs: 10_000,
    maxBodyBytes: 4096,
  });
  const port = await relay.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${String(port)}`;
});

afterEach(async () => {
  await relay.close();
});

describe("relay server", () => {
  it("serves the companion page and identifies itself as a relay", async () => {
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("companion");
    const info = await fetch(`${base}/api/relay`);
    expect(await info.json()).toEqual({ relay: true, bridgePath: BRIDGE_WS_PATH });
  });

  it("welcomes a bridge with a page URL carrying its code", async () => {
    const bridge = new FakeBridge(`${base.replace("http", "ws")}${BRIDGE_WS_PATH}`);
    const reply = await bridge.hello();
    expect(reply).toMatchObject({ type: "welcome", code: CODE, pageUrl: `https://relay.test/?code=${CODE}` });
    expect(relay.registry.lookup(CODE)).not.toBeNull();
    bridge.ws.close();
  });

  it("rejects a malformed code and a duplicate code", async () => {
    const wsUrl = `${base.replace("http", "ws")}${BRIDGE_WS_PATH}`;
    const bad = new FakeBridge(wsUrl);
    expect(await bad.hello("nope")).toEqual({ type: "rejected", reason: "invalid-code" });
    expect(await bad.closed()).toBe(1008);

    const first = new FakeBridge(wsUrl);
    await first.hello();
    const second = new FakeBridge(wsUrl);
    expect(await second.hello()).toEqual({ type: "rejected", reason: "code-in-use" });
    first.ws.close();
  });

  it("forwards the SDP handshake from page to bridge and back, keyed by session code", async () => {
    const bridge = new FakeBridge(`${base.replace("http", "ws")}${BRIDGE_WS_PATH}`);
    await bridge.hello();
    const forwarded = bridge.next();
    const pageCall = fetch(`${base}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json", [SESSION_CODE_HEADER]: "abcd-efgh" },
      body: JSON.stringify({ sdp: "v=0 offer" }),
    });
    const req = await forwarded;
    expect(req).toMatchObject({ type: "request", method: "POST", path: "/api/session", body: { sdp: "v=0 offer" } });
    if (req.type !== "request") throw new Error("expected request");
    bridge.send({ type: "response", id: req.id, status: 201, body: { sdp: "v=0 answer", sessionId: "s_1" } });
    const res = await pageCall;
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ sdp: "v=0 answer", sessionId: "s_1" });
    bridge.ws.close();
  });

  it("answers 401 without a code and 404 for an unknown code without touching any bridge", async () => {
    const noCode = await fetch(`${base}/api/state`);
    expect(noCode.status).toBe(401);
    const unknown = await fetch(`${base}/api/state`, { headers: { [SESSION_CODE_HEADER]: "ZZZZZZZZ" } });
    expect(unknown.status).toBe(404);
    const events = await fetch(`${base}/api/events?code=ZZZZZZZZ`);
    expect(events.status).toBe(404);
  });

  it("refuses paths that are not part of the forwardable surface", async () => {
    const res = await fetch(`${base}/hooks/stop`, { method: "POST", headers: { [SESSION_CODE_HEADER]: CODE } });
    expect(res.status).toBe(404);
  });

  it("streams bridge events to every attached page", async () => {
    const bridge = new FakeBridge(`${base.replace("http", "ws")}${BRIDGE_WS_PATH}`);
    await bridge.hello();
    const stream = await fetch(`${base}/api/events?code=${CODE}`);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    // Give the subscription a moment to attach before publishing.
    await new Promise((r) => setTimeout(r, 20));
    bridge.send({ type: "event", event: { kind: "status", status: { voiceConnected: true } } });
    bridge.send({ type: "event", event: { kind: "whiteboard", board: null } });
    const events = await readSse(stream, 2);
    expect(events).toEqual([{ kind: "status", status: { voiceConnected: true } }, { kind: "whiteboard", board: null }]);
    bridge.ws.close();
  });

  it("sends heartbeat events on the page stream so the page can judge its health", async () => {
    await relay.close();
    relay = createRelayServer({
      staticDir,
      publicOrigin: "https://relay.test",
      sessionTtlMs: 60_000,
      requestTimeoutMs: 500,
      heartbeatMs: 20,
      maxBodyBytes: 4096,
    });
    const port = await relay.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${String(port)}`;
    const bridge = new FakeBridge(`${base.replace("http", "ws")}${BRIDGE_WS_PATH}`);
    await bridge.hello();
    const stream = await fetch(`${base}/api/events?code=${CODE}`);
    const [beat] = await readSse(stream, 1);
    expect(beat).toMatchObject({ kind: "heartbeat", everyMs: 20 });
    bridge.ws.close();
  });

  it("fails pending page requests with 502 when the bridge disconnects, then forgets the code", async () => {
    const bridge = new FakeBridge(`${base.replace("http", "ws")}${BRIDGE_WS_PATH}`);
    await bridge.hello();
    const forwarded = bridge.next();
    const pageCall = fetch(`${base}/api/state`, { headers: { [SESSION_CODE_HEADER]: CODE } });
    await forwarded;
    bridge.ws.close();
    const res = await pageCall;
    expect(res.status).toBe(502);
    await new Promise((r) => setTimeout(r, 20));
    expect(relay.registry.lookup(CODE)).toBeNull();
  });

  it("dropBridge closes the bridge socket and forgets the code", async () => {
    const bridge = new FakeBridge(`${base.replace("http", "ws")}${BRIDGE_WS_PATH}`);
    await bridge.hello();
    const closed = bridge.closed();
    expect(relay.dropBridge("abcd-efgh")).toBe(true);
    expect(await closed).toBe(1008);
    expect(relay.registry.lookup(CODE)).toBeNull();
    expect(relay.dropBridge(CODE)).toBe(false);
  });

  it("times out a forwarded request the bridge never answers", async () => {
    const bridge = new FakeBridge(`${base.replace("http", "ws")}${BRIDGE_WS_PATH}`);
    await bridge.hello();
    const res = await fetch(`${base}/api/state`, { headers: { [SESSION_CODE_HEADER]: CODE } });
    expect(res.status).toBe(504);
    bridge.ws.close();
  });

  it("rejects oversized and non-JSON bodies before forwarding", async () => {
    const bridge = new FakeBridge(`${base.replace("http", "ws")}${BRIDGE_WS_PATH}`);
    await bridge.hello();
    const big = await fetch(`${base}/api/session`, {
      method: "POST",
      headers: { [SESSION_CODE_HEADER]: CODE },
      body: "x".repeat(5000),
    });
    expect(big.status).toBe(413);
    const bad = await fetch(`${base}/api/session`, {
      method: "POST",
      headers: { [SESSION_CODE_HEADER]: CODE },
      body: "not json",
    });
    expect(bad.status).toBe(400);
    expect(bridge.received.filter((m) => m.type === "request")).toHaveLength(0);
    bridge.ws.close();
  });
});
