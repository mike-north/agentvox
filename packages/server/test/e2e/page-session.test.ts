/**
 * The call loop's DevTools connection settles every call.
 *
 * The regression: a run finished its scenario and then held the machine-wide run lock for 30
 * minutes. One awaited step after the scenario, `page.evaluate`, rides on `PageSession.send`,
 * which had no timeout and no handler for the socket closing or failing, so a DevTools socket
 * that never answered (or went away) left the step pending forever.
 *
 * @see https://chromedevtools.github.io/devtools-protocol/ (calls are `{id, method, params}`, answered by `{id, result}`)
 */
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { PageSession } from "../../e2e/harness/chrome.js";

const servers: WebSocketServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    for (const c of s.clients) c.terminate();
    s.close();
  }
});

/** A loopback DevTools stand-in on a free port that hands each connection to `onConnection`. */
async function devtools(onConnection: (ws: WebSocket) => void): Promise<string> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  servers.push(server);
  server.on("connection", onConnection);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  return `ws://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

/** A client socket to `url`, once open. */
async function openSocket(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  return ws;
}

describe("PageSession.send", () => {
  it("regression: rejects, naming the call, when the socket never answers", async () => {
    const url = await devtools(() => undefined);
    const page = await PageSession.open(url, 150);
    await expect(page.evaluate("1")).rejects.toThrow(/Runtime\.evaluate got no answer in 150 ms/);
    page.close();
  });

  it("regression: rejects every pending call when the socket closes", async () => {
    const url = await devtools((ws) => {
      ws.on("message", () => {
        ws.close();
      });
    });
    const page = await PageSession.open(url, 10_000);
    const calls = [page.send("A.one"), page.send("A.two")].map((p) => expect(p).rejects.toThrow(/the socket closed/));
    await Promise.all(calls);
  });

  it("rejects a call made after the socket closed", async () => {
    const url = await devtools((ws) => {
      ws.close();
    });
    const page = await PageSession.open(url, 10_000);
    await new Promise((r) => setTimeout(r, 100));
    await expect(page.send("A.late")).rejects.toThrow(/the socket is not open/);
  });

  it("regression: rejects every pending call with the error when the socket errors", async () => {
    const url = await devtools(() => undefined);
    const ws = await openSocket(url);
    const page = PageSession.over(ws, 10_000);
    const calls = [page.send("A.one"), page.send("A.two")].map((p) => expect(p).rejects.toThrow("devtools: socket error: read ECONNRESET"));
    ws.emit("error", new Error("read ECONNRESET"));
    await Promise.all(calls);
    page.close();
  });

  it("regression: rejects a call at once when the socket fails to send it", async () => {
    const url = await devtools(() => undefined);
    const ws = await openSocket(url);
    // A write that fails (the socket went away under an open WebSocket) answers through send's callback.
    Object.assign(ws, {
      send: (_data: string, cb: (err?: Error) => void) => {
        cb(new Error("write EPIPE"));
      },
    });
    const page = PageSession.over(ws, 10_000);
    const started = Date.now();
    await expect(page.send("A.write")).rejects.toThrow("devtools: A.write: write EPIPE");
    expect(Date.now() - started).toBeLessThan(1_000);
    page.close();
  });

  it("still resolves a call Chrome answers", async () => {
    const url = await devtools((ws) => {
      ws.on("message", (raw: Buffer) => {
        const { id } = JSON.parse(raw.toString("utf8")) as { id: number };
        ws.send(JSON.stringify({ id, result: { result: { value: 42 } } }));
      });
    });
    const page = await PageSession.open(url, 5_000);
    await expect(page.evaluate("6*7")).resolves.toBe(42);
    page.close();
  });
});
