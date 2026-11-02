/**
 * Tests for the companion SSE broadcaster.
 *
 * @see https://html.spec.whatwg.org/multipage/server-sent-events.html
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ServerStatus, UiEvent, Whiteboard } from "../../src/core/contracts.js";
import { Router } from "../../src/http/router.js";
import { UiStream } from "../../src/http/ui-stream.js";
import { listen, SseReader, type RunningServer } from "./helpers.js";

const STATUS: ServerStatus = {
  boundSession: { label: "demo", cwd: "/work/demo", sessionId: "s-1" },
  voiceConnected: false,
  voiceMuted: false,
  activeDelegationId: null,
  pendingPermission: null,
  hooksSeen: false,
  mailbox: null,
};
const BOARD: Whiteboard = {
  title: "Plan",
  summary: "Two steps.",
  markdown: "# Plan",
  mermaid: null,
  updatedAt: "2024-01-15T10:30:00.000Z",
};
const statusEvent: UiEvent = { kind: "status", status: STATUS };
const boardEvent: UiEvent = { kind: "whiteboard", board: BOARD };

let server: RunningServer | undefined;
const readers: SseReader[] = [];

async function setup(stream: UiStream): Promise<RunningServer> {
  const router = new Router();
  stream.register(router);
  server = await listen(router);
  return server;
}

async function subscribe(baseUrl: string, clientId?: string): Promise<SseReader> {
  const query = clientId === undefined ? "" : `?client=${encodeURIComponent(clientId)}`;
  const res = await fetch(`${baseUrl}/api/events${query}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = new SseReader(res);
  readers.push(reader);
  await reader.readUntil((t) => t.includes(": connected"));
  return reader;
}

afterEach(async () => {
  await Promise.all(readers.splice(0).map((r) => r.cancel()));
  await server?.close();
  server = undefined;
});

describe("UiStream", () => {
  it("delivers broadcast events to every subscriber as JSON data frames", async () => {
    const stream = new UiStream();
    const { baseUrl } = await setup(stream);
    const a = await subscribe(baseUrl);
    const b = await subscribe(baseUrl);
    const caption: UiEvent = { kind: "caption", role: "user", text: "hello", final: false };

    stream.broadcast(caption);

    for (const r of [a, b]) {
      await r.readUntil((t) => t.includes('"kind":"caption"'));
      expect(r.dataEvents()).toEqual([caption]);
    }
  });

  it("replays the latest status and whiteboard to a late subscriber", async () => {
    const stream = new UiStream();
    const { baseUrl } = await setup(stream);
    stream.broadcast({ kind: "status", status: { ...STATUS, voiceConnected: false } });
    stream.broadcast(statusEvent);
    stream.broadcast(boardEvent);

    const late = await subscribe(baseUrl);
    await late.readUntil((t) => t.includes('"kind":"whiteboard"'));

    expect(late.dataEvents()).toEqual([statusEvent, boardEvent]);
  });

  it("does not replay transient caption or log events", async () => {
    const stream = new UiStream();
    const { baseUrl } = await setup(stream);
    stream.broadcast({ kind: "caption", role: "assistant", text: "hi", final: true });
    stream.broadcast({ kind: "log", level: "info", message: "x" });
    stream.broadcast(boardEvent);

    const late = await subscribe(baseUrl);
    await late.readUntil((t) => t.includes('"kind":"whiteboard"'));

    expect(late.dataEvents()).toEqual([boardEvent]);
  });

  it("replays a cleared whiteboard (null board) rather than a stale one", async () => {
    const stream = new UiStream();
    const { baseUrl } = await setup(stream);
    stream.broadcast(boardEvent);
    stream.broadcast({ kind: "whiteboard", board: null });

    const late = await subscribe(baseUrl);
    await late.readUntil((t) => t.includes('"board":null'));

    expect(late.dataEvents()).toEqual([{ kind: "whiteboard", board: null }]);
  });

  it("sends heartbeat data events (not comments, which EventSource hides) while idle", async () => {
    const stream = new UiStream({ heartbeatMs: 20 });
    const { baseUrl } = await setup(stream);
    const reader = await subscribe(baseUrl);

    await reader.readUntil((t) => t.includes('"kind":"heartbeat"'));

    const beats = reader.dataEvents().filter((e) => (e as { kind: string }).kind === "heartbeat");
    expect(beats.length).toBeGreaterThan(0);
    expect(beats[0]).toMatchObject({ kind: "heartbeat", everyMs: 20 });
    expect(typeof (beats[0] as { at: unknown }).at).toBe("number");
  });

  it("forgets a subscriber when it disconnects", async () => {
    const stream = new UiStream();
    const { baseUrl } = await setup(stream);
    const reader = await subscribe(baseUrl);
    expect(stream.subscriberCount).toBe(1);

    await reader.cancel();
    const deadline = Date.now() + 2000;
    while (stream.subscriberCount > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(stream.subscriberCount).toBe(0);
    expect(() => {
      stream.broadcast(statusEvent);
    }).not.toThrow();
  });

  it("reports a page gone only when its last stream closes, and seen again when it returns", async () => {
    const gone: string[] = [];
    const seen: string[] = [];
    const stream = new UiStream({ onClientGone: (id) => gone.push(id), onClientSeen: (id) => seen.push(id) });
    const { baseUrl } = await setup(stream);
    const first = await subscribe(baseUrl, "tab-1");
    const second = await subscribe(baseUrl, "tab-1");
    expect(seen).toEqual(["tab-1"]);
    expect(stream.hasClient("tab-1")).toBe(true);

    await first.cancel();
    await new Promise((r) => setTimeout(r, 50));
    expect(gone).toEqual([]);

    await second.cancel();
    const deadline = Date.now() + 2000;
    while (gone.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(gone).toEqual(["tab-1"]);
    expect(stream.hasClient("tab-1")).toBe(false);

    await subscribe(baseUrl, "tab-1");
    expect(seen).toEqual(["tab-1", "tab-1"]);
  });

  it("never reports a stream that carried no client id", async () => {
    const gone: string[] = [];
    const stream = new UiStream({ onClientGone: (id) => gone.push(id) });
    const { baseUrl } = await setup(stream);
    const reader = await subscribe(baseUrl);
    await reader.cancel();
    const deadline = Date.now() + 500;
    while (stream.subscriberCount > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(gone).toEqual([]);
  });

  it("close() ends open streams", async () => {
    const stream = new UiStream();
    const { baseUrl } = await setup(stream);
    const reader = await subscribe(baseUrl);

    stream.close();

    await expect(reader.readUntil(() => false)).resolves.toContain(": connected");
    expect(stream.subscriberCount).toBe(0);
  });
});
