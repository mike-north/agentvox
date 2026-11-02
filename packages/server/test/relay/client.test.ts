/**
 * End-to-end over loopback: the real {@link RelayClient} (bridge side) connected to the real relay
 * server, with a fake companion page using plain `fetch`. Verifies that forwarded page requests
 * reach the bridge handler with the local route's semantics, that UI events reach pages (and are
 * replayed to late ones), and that a rejected code fails fast while a dropped link reconnects.
 */
import { createRelayServer, SESSION_CODE_HEADER, type RelayServer } from "@voice-claude/relay";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleRelayRequest } from "../../src/http/api.js";
import type { ServerStatus } from "../../src/core/contracts.js";
import { RelayClient } from "../../src/relay/client.js";
import { SseReader } from "../http/helpers.js";

const CODE = "ABCDEFGH";
const STATUS: ServerStatus = {
  boundSession: null,
  voiceConnected: false,
  voiceMuted: false,
  activeDelegationId: null,
  pendingPermission: null,
  hooksSeen: false,
  relay: { code: "ABCD-EFGH", pageUrl: null, connected: true },
};

let relay: RelayServer;
let base: string;
let wsUrl: string;
const clients: RelayClient[] = [];

beforeEach(async () => {
  relay = createRelayServer({
    staticDir: null,
    publicOrigin: "https://relay.test",
    sessionTtlMs: 60_000,
    requestTimeoutMs: 1000,
    heartbeatMs: 10_000,
    maxBodyBytes: 64 * 1024,
  });
  const port = await relay.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${String(port)}`;
  wsUrl = `ws://127.0.0.1:${String(port)}/bridge`;
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  await relay.close();
});

function bridge(overrides: Partial<ConstructorParameters<typeof RelayClient>[0]> = {}): RelayClient {
  const offers: string[] = [];
  const client = new RelayClient({
    url: wsUrl,
    code: CODE,
    handle: (request) =>
      handleRelayRequest(
        {
          createVoiceSession: (sdp, _clientId) => {
            offers.push(sdp);
            return Promise.resolve({ sdpAnswer: "v=0 answer", sessionId: "live_1" });
          },
          getStatus: () => STATUS,
          endConversation: () => undefined,
          endVoice: () => Promise.resolve(false),
        },
        request,
      ),
    initialBackoffMs: 20,
    maxBackoffMs: 20,
    ...overrides,
  });
  clients.push(client);
  return client;
}

describe("RelayClient against the relay", () => {
  it("claims its code and answers a page's SDP exchange exactly like the local route", async () => {
    const client = bridge();
    const welcome = await client.start();
    expect(welcome.pageUrl).toBe(`https://relay.test/?code=${CODE}`);
    expect(client.info()).toEqual({ code: CODE, pageUrl: welcome.pageUrl, connected: true });

    const res = await fetch(`${base}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json", [SESSION_CODE_HEADER]: "abcd-efgh" },
      body: JSON.stringify({ sdp: "v=0 offer\r\n" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sdp: "v=0 answer", sessionId: "live_1" });

    const bad = await fetch(`${base}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json", [SESSION_CODE_HEADER]: CODE },
      body: JSON.stringify({ sdp: "   " }),
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "sdp: sdp must not be empty" });

    const state = await fetch(`${base}/api/state`, { headers: { [SESSION_CODE_HEADER]: CODE } });
    expect(await state.json()).toEqual(STATUS);
  });

  it("never exposes hook or tool endpoints through the relay", async () => {
    await bridge().start();
    const deps = { createVoiceSession: () => Promise.reject(new Error("x")), getStatus: () => STATUS, endConversation: () => undefined, endVoice: () => Promise.resolve(false) };
    expect(await handleRelayRequest(deps, {
      method: "POST",
      path: "/api/tools/say",
      body: { text: "hi" },
    })).toEqual({ status: 404, body: { error: "not found" } });
    const res = await fetch(`${base}/api/bind`, { method: "POST", headers: { [SESSION_CODE_HEADER]: CODE } });
    expect(res.status).toBe(404);
  });

  it("forwards End conversation to the bridge handler", async () => {
    let ended = 0;
    const result = await handleRelayRequest(
      { createVoiceSession: () => Promise.reject(new Error("x")), getStatus: () => STATUS, endConversation: () => { ended++; }, endVoice: () => Promise.resolve(false) },
      { method: "POST", path: "/api/conversation/end", body: null },
    );
    expect(result).toEqual({ status: 200, body: { ok: true } });
    expect(ended).toBe(1);
  });

  it("forwards Hang up to the bridge handler so a phone's page can end the call", async () => {
    const hangUps: (string | null)[] = [];
    const deps = { createVoiceSession: () => Promise.reject(new Error("x")), getStatus: () => STATUS, endConversation: () => undefined, endVoice: (id: string | null) => { hangUps.push(id); return Promise.resolve(true); } };
    const result = await handleRelayRequest(deps, { method: "POST", path: "/api/voice/end", body: { clientId: "phone-1" } });
    expect(result).toEqual({ status: 200, body: { ok: true, wasLive: true } });
    expect(await handleRelayRequest(deps, { method: "POST", path: "/api/voice/end", body: null })).toMatchObject({ status: 200 });
    expect(hangUps).toEqual(["phone-1", null]);
  });

  it("answers 500 when the bridge handler throws", async () => {
    const client = bridge({ handle: () => Promise.reject(new Error("boom")) });
    await client.start();
    const res = await fetch(`${base}/api/state`, { headers: { [SESSION_CODE_HEADER]: CODE } });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "boom" });
  });

  it("publishes events to pages and replays retained state to a late page", async () => {
    const client = bridge();
    await client.start();
    client.publish({ kind: "status", status: STATUS }, "status");
    client.publish({ kind: "log", level: "info", message: "transient" });
    await new Promise((r) => setTimeout(r, 20));
    const late = new SseReader(await fetch(`${base}/api/events?code=${CODE}`));
    await late.readUntil((t) => t.includes('"kind":"status"'));
    expect(late.dataEvents()).toEqual([{ kind: "status", status: STATUS }]);
    await late.cancel();
  });

  it("fails start() when the relay rejects the code and does not retry", async () => {
    await bridge().start();
    const dup = bridge();
    await expect(dup.start()).rejects.toThrow(/code-in-use/);
    await new Promise((r) => setTimeout(r, 60));
    expect(dup.info().connected).toBe(false);
  });

  it("reconnects with the same code after the relay drops the socket", async () => {
    const infos: boolean[] = [];
    const client = bridge({ onInfoChanged: (i) => infos.push(i.connected) });
    await client.start();
    expect(relay.dropBridge(CODE)).toBe(true);
    await waitFor(() => infos.length >= 3 && infos[2] === true);
    expect(infos).toEqual([true, false, true]);
    const state = await fetch(`${base}/api/state`, { headers: { [SESSION_CODE_HEADER]: CODE } });
    expect(state.status).toBe(200);
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}
