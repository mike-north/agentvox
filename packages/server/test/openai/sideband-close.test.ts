/**
 * The real SDK sideband socket, against a local WebSocket server standing in for GPT-Live: what
 * the socket said when it closed (code, reason, unsent count) must reach {@link SidebandLike}
 * listeners instead of being reduced to the fact that it closed. Nothing leaves the machine.
 *
 * Expected values come from the WebSocket closing handshake: the server's close code and reason
 * are what the client reports, and code 1006 is what a client reports when the connection is lost
 * with no closing handshake.
 *
 * @see https://www.rfc-editor.org/rfc/rfc6455#section-7.4
 */
import { afterEach, describe, expect, it } from "vitest";
import OpenAI from "openai";
import { WebSocketServer, type WebSocket } from "ws";
import { connectSideband, type SidebandClose } from "../../src/openai/live-session.js";

let wss: WebSocketServer | undefined;

afterEach(async () => {
  for (const client of wss?.clients ?? []) client.terminate();
  await new Promise<void>((resolve) => {
    if (wss === undefined) resolve();
    else {
      wss.close(() => {
        resolve();
      });
    }
  });
  wss = undefined;
});

/** Serves one sideband connection that runs `onConnection`, and attaches the SDK to it. */
async function attach(onConnection: (socket: WebSocket) => void) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  wss = server;
  await new Promise<void>((resolve) => server.once("listening", resolve));
  server.on("connection", onConnection);
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a TCP address");
  const client = new OpenAI({ apiKey: "test-key-not-real", baseURL: `http://127.0.0.1:${String(address.port)}/v1` });
  return connectSideband(client, "live_test_session");
}

function nextClose(sideband: ReturnType<typeof connectSideband>): Promise<SidebandClose> {
  return new Promise((resolve) => {
    sideband.on("close", (close) => {
      resolve(close);
    });
  });
}

describe("connectSideband close", () => {
  // Bug (a dropped call was logged only as "disconnected"): the adapter discarded the close
  // arguments, so the log could not tell a lost connection from a deliberate close.
  it("regression: reports the code and reason the server closed with", async () => {
    const sideband = await attach((socket) => {
      socket.close(4001, "idle timeout");
    });
    expect(await nextClose(sideband)).toEqual({ code: 4001, reason: "idle timeout", unsent: 0 });
  });

  it("reports 1006 when the connection is lost without a closing handshake", async () => {
    const sideband = await attach((socket) => {
      socket.terminate();
    });
    const close = await nextClose(sideband);
    expect(close.code).toBe(1006);
    expect(close.unsent).toBe(0);
  });
});
