/**
 * Tests for posting messages to a session inbox socket, against a fake Unix-socket server.
 * The message line format is undocumented upstream; these tests pin our chosen serialization.
 *
 * @see https://code.claude.com/docs/en/cross-session-messaging
 * @see https://github.com/anthropics/claude-code/issues/103048
 * @see https://github.com/anthropics/claude-code/issues/103123
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeInboxAuth, encodeInboxUserMessage, postToSession } from "../../src/claude/inbox.js";

interface FakeInbox {
  readonly socketPath: string;
  /** Resolves with everything the client has written once it sends FIN or `settleMs` passes. */
  received(): Promise<string>;
  close(): Promise<void>;
}

let dir: string;
const servers: Server[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vc-inbox-"));
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((done) => s.close(() => { done(); }))));
  await rm(dir, { recursive: true, force: true });
});

/** Starts a fake inbox. `onData` may write a reply and/or close the connection. */
async function startFakeInbox(onData?: (socket: Socket) => void): Promise<FakeInbox> {
  const socketPath = join(dir, "4242.sock");
  let buffer = "";
  let sockets: Socket[] = [];
  let notify: (() => void) | undefined;
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.setEncoding("utf8");
    socket.on("data", (d: string) => {
      buffer += d;
      notify?.();
      onData?.(socket);
    });
    socket.on("error", () => undefined);
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(socketPath, ready));
  return {
    socketPath,
    received: async () => {
      if (buffer === "") await new Promise<void>((got) => { notify = got; });
      return buffer;
    },
    close: () => {
      for (const s of sockets) s.destroy();
      sockets = [];
      return Promise.resolve();
    },
  };
}

describe("wire encoding", () => {
  it("encodes the documented auth line", () => {
    expect(encodeInboxAuth("abc")).toBe('{"type":"auth","token":"abc"}\n');
  });

  it("encodes a user message as one JSON line with newlines escaped", () => {
    const line = encodeInboxUserMessage('say "hi"\nsecond line');
    expect(line).toBe('{"type":"user","message":{"role":"user","content":"say \\"hi\\"\\nsecond line"}}\n');
    expect(line.indexOf("\n")).toBe(line.length - 1);
  });
});

describe("postToSession", () => {
  it.each(["before connecting", "while awaiting a reply"])("cancels the post and its timers %s", async (phase) => {
    const inbox = await startFakeInbox();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const cancellation = new AbortController();
      const posting = postToSession({ socketPath: inbox.socketPath, token: null }, "fixture request", { signal: cancellation.signal, replyWindowMs: 60_000 });
      const outcome = posting.catch((error: unknown) => error);
      if (phase === "while awaiting a reply") await inbox.received();
      cancellation.abort(new Error("fixture cancellation"));
      expect.soft(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await outcome).toEqual(expect.objectContaining({ message: "fixture cancellation" }));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await inbox.close();
      vi.useRealTimers();
    }
  });

  it.each([false, true])("times out and closes a backpressured write with early peer EOF = %s", async (earlyEof) => {
    const socketPath = join(dir, "backpressured.sock");
    let accept: ((socket: Socket) => void) | undefined;
    const accepted = new Promise<Socket>((resolve) => {
      accept = resolve;
    });
    const server = createServer({ pauseOnConnect: true }, (socket) => {
      socket.on("error", () => undefined);
      // End only the reply side. The inbox still has not accepted the payload.
      if (earlyEof) socket.end();
      accept?.(socket);
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(socketPath, ready));

    const timeoutMs = 100;
    const cancellation = new AbortController();
    const fallbackTimer = setTimeout(() => {
      cancellation.abort(new Error("The write did not honor its transport deadline."));
    }, timeoutMs * 10);
    const posting = postToSession({ socketPath, token: null }, "x".repeat(16 * 1024 * 1024), {
      signal: cancellation.signal,
      timeoutMs,
    });
    const peer = await accepted;
    const peerClosed = new Promise<void>((resolve) => peer.once("close", resolve));

    try {
      const outcome = await posting.catch((error: unknown) => error);
      peer.resume();
      await peerClosed;
      expect(outcome).toEqual(expect.objectContaining({
        message: `Timed out after ${String(timeoutMs)} ms writing to inbox socket ${socketPath}`,
      }));
    } finally {
      clearTimeout(fallbackTimer);
      cancellation.abort();
      peer.destroy();
    }
  });

  it("does not start a post whose owner has already cancelled it", async () => {
    const cancellation = new AbortController();
    cancellation.abort(new Error("fixture cancellation"));
    await expect(postToSession({ socketPath: join(dir, "missing.sock"), token: null }, "fixture request", { signal: cancellation.signal })).rejects.toThrow("fixture cancellation");
  });

  it("writes exactly one message line when there is no token", async () => {
    const inbox = await startFakeInbox();
    const result = await postToSession({ socketPath: inbox.socketPath, token: null }, "hello there", {
      replyWindowMs: 30,
    });
    expect(await inbox.received()).toBe(
      '{"type":"user","message":{"role":"user","content":"hello there"}}\n',
    );
    expect(result).toMatchObject({ reply: "", replyBytes: 0 });
  });

  it("writes the auth line first when a token is present", async () => {
    const inbox = await startFakeInbox();
    await postToSession({ socketPath: inbox.socketPath, token: "secret-token" }, "do the thing", {
      replyWindowMs: 30,
    });
    expect(await inbox.received()).toBe(
      '{"type":"auth","token":"secret-token"}\n' +
        '{"type":"user","message":{"role":"user","content":"do the thing"}}\n',
    );
  });

  it("sends neither authentication nor a message when the session is retired before the connection is ready", async () => {
    let bytes = 0;
    const inbox = await startFakeInbox((socket) => { bytes += 1; socket.end(); });
    await expect(postToSession({ socketPath: inbox.socketPath, token: "fake-token" }, "private request", { canWrite: () => false })).rejects.toThrow(/no longer using/i);
    expect(bytes).toBe(0);
  });

  it("captures the response written by the session", async () => {
    const inbox = await startFakeInbox((socket) => {
      socket.write('{"type":"ack"}\n');
    });
    const result = await postToSession({ socketPath: inbox.socketPath, token: null }, "ping", {
      replyWindowMs: 100,
    });
    expect(result.reply).toBe('{"type":"ack"}\n');
  });

  it("reports how long the connect and the whole post took, and how many bytes came back", async () => {
    const inbox = await startFakeInbox((socket) => {
      socket.end("ok\n");
    });
    const result = await postToSession({ socketPath: inbox.socketPath, token: null }, "ping", {
      replyWindowMs: 1000,
    });
    expect(result.replyBytes).toBe(3);
    expect(result.connectMs).toBeGreaterThanOrEqual(0);
    expect(result.connectMs).toBeLessThanOrEqual(result.totalMs);
  });

  it("resolves as soon as the peer closes, without waiting out the reply window", async () => {
    const inbox = await startFakeInbox((socket) => {
      socket.end("bye\n");
    });
    const started = performance.now();
    const result = await postToSession({ socketPath: inbox.socketPath, token: null }, "ping", {
      replyWindowMs: 5000,
    });
    expect(result.reply).toBe("bye\n");
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("rejects with the socket path when the socket does not exist", async () => {
    const missing = join(dir, "missing.sock");
    await expect(postToSession({ socketPath: missing, token: null }, "x")).rejects.toThrow(missing);
  });

  it("rejects with the socket path when nothing is listening on the path", async () => {
    // A stale socket file from a dead session: the path exists but refuses connections.
    const inbox = await startFakeInbox();
    const stale = inbox.socketPath;
    await new Promise<void>((done) => servers[0]?.close(() => { done(); }));
    await expect(postToSession({ socketPath: stale, token: null }, "x")).rejects.toThrow(stale);
  });
});
