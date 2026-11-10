/**
 * Tests for the mailbox store boundary: environment configuration, the in-memory fake that other
 * mailbox tests rely on, and the real SDK-backed store's handling of a request the bucket never
 * finishes: an aborted signal must drop the request (the socket closes) and reject the call, so the
 * mailbox's bound on store calls frees what waits on it; a large upload the network stops taking
 * fails after the idle bound, one still moving is never cut, and a failed attempt is retried as
 * the SDK would. Those run the real AWS SDK against local servers on 127.0.0.1 standing in for S3;
 * nothing leaves the machine. These stand-ins are the only place the idle bound is tested: loopback
 * buffers several MB, so the stalled and moving uploads use bodies far larger than the page copy.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/ShareObjectPreSignedURL.html
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html
 */
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import { crc32 } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  ObjectTooLargeError,
  UPLOAD_CHUNK_BYTES,
  UploadStalledError,
  createS3Store,
  storeFromEnv,
  type MailboxStore,
} from "../../src/mailbox/s3-store.js";
import { fakeStore } from "./fake-store.js";

describe("storeFromEnv", () => {
  it("returns options when bucket and region are both set", () => {
    expect(storeFromEnv({ VOX_MAILBOX_BUCKET: "b", AWS_REGION: "us-west-2" })).toEqual({
      bucket: "b",
      region: "us-west-2",
    });
  });

  it("returns null when the bucket is missing or empty", () => {
    expect(storeFromEnv({ AWS_REGION: "us-west-2" })).toBeNull();
    expect(storeFromEnv({ VOX_MAILBOX_BUCKET: "", AWS_REGION: "us-west-2" })).toBeNull();
  });

  it("returns null when the region is missing or empty", () => {
    expect(storeFromEnv({ VOX_MAILBOX_BUCKET: "b" })).toBeNull();
    expect(storeFromEnv({ VOX_MAILBOX_BUCKET: "b", AWS_REGION: "" })).toBeNull();
  });
});

describe("fakeStore", () => {
  it("round-trips an object and returns null for a missing key", async () => {
    const { store, objects } = fakeStore();
    await store.putObject("a/offer", Uint8Array.of(1, 2, 3), "application/octet-stream");
    expect(await store.getObject("a/offer", 3)).toEqual(Uint8Array.of(1, 2, 3));
    expect(objects.has("a/offer")).toBe(true);
    expect(await store.getObject("a/answer", 3)).toBeNull();
  });

  it("refuses an object larger than the reader's cap", async () => {
    const { store } = fakeStore();
    await store.putObject("a/offer", Uint8Array.of(1, 2, 3, 4), "application/octet-stream");
    await expect(store.getObject("a/offer", 3)).rejects.toBeInstanceOf(ObjectTooLargeError);
  });

  it("presigns deterministic URLs and records them", async () => {
    const { store, presigned } = fakeStore();
    expect(await store.presign("PUT", "a/offer", 60000)).toBe("https://fake.s3/a/offer?m=PUT&ttl=60000");
    expect(presigned).toEqual(["https://fake.s3/a/offer?m=PUT&ttl=60000"]);
  });

  it("reports no credential expiry unless given one", async () => {
    expect(await fakeStore().store.credentialExpiry()).toBeNull();
    const at = new Date("2024-01-15T10:30:00.000Z");
    expect(await fakeStore({ credentialExpiry: at }).store.credentialExpiry()).toEqual(at);
  });
});

/** How long the tests below wait before aborting a request the stand-in never finishes. */
const ABORT_AFTER_MS = 100;

const servers: (HttpServer | TcpServer)[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    if ("closeAllConnections" in server) server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  }
});

/** Listens on an ephemeral loopback port and resolves the port. */
async function listen(server: HttpServer | TcpServer): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/** The idle bound the tests below give the store, so a stall shows in a fraction of a second. */
const IDLE_MS = 500;

/**
 * The real SDK-backed store, sending to a stand-in for S3 on `port` with obviously fake
 * credentials, the SDK's own retries off so each attempt is visible, and the idle bound shortened.
 */
function storeAt(port: number): MailboxStore {
  return createS3Store(
    { bucket: "agentvox-test", region: "us-east-1" },
    {
      client: {
        endpoint: `http://127.0.0.1:${String(port)}`,
        forcePathStyle: true,
        credentials: { accessKeyId: "AKIDFAKEFORTESTS", secretAccessKey: "fake-secret-for-tests" },
        maxAttempts: 1,
      },
      uploadIdleMs: IDLE_MS,
    },
  );
}

/** A stand-in that accepts every connection and never answers, recording when each one closes. */
async function silentBucket(): Promise<{ port: number; connections: Socket[]; closed: () => number }> {
  const connections: Socket[] = [];
  let closed = 0;
  const server = createTcpServer((socket) => {
    connections.push(socket);
    socket.on("data", () => undefined);
    socket.on("close", () => {
      closed++;
    });
  });
  return { port: await listen(server), connections, closed: () => closed };
}

/** Resolves once `check` holds, polling every 10 ms. */
async function until(check: () => boolean): Promise<void> {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("createS3Store with a bucket that never finishes a request (unbounded store call bug)", () => {
  it("drops a write when its signal aborts, closing the connection", async () => {
    const bucket = await silentBucket();
    const writing = storeAt(bucket.port).putObject("calls/a/status", Uint8Array.of(1, 2, 3), "application/octet-stream", AbortSignal.timeout(ABORT_AFTER_MS));
    await expect(writing).rejects.toThrow();
    expect(bucket.connections).toHaveLength(1);
    await until(() => bucket.closed() === 1);
  });

  it("drops a read when its signal aborts, closing the connection", async () => {
    const bucket = await silentBucket();
    const reading = storeAt(bucket.port).getObject("calls/a/offer", 1024, AbortSignal.timeout(ABORT_AFTER_MS));
    await expect(reading).rejects.toThrow();
    await until(() => bucket.closed() === 1);
  });

  it("drops a read whose body stops arriving when its signal aborts", async () => {
    let closed = false;
    const server = createHttpServer((req, res) => {
      req.socket.on("close", () => {
        closed = true;
      });
      // Headers and the first bytes of a 100-byte body, then nothing more.
      res.writeHead(206, { "content-length": "100", "content-range": "bytes 0-99/100", "content-type": "application/octet-stream" });
      res.write(new Uint8Array(10));
    });
    const reading = storeAt(await listen(server)).getObject("calls/a/control", 1024, AbortSignal.timeout(ABORT_AFTER_MS));
    await expect(reading).rejects.toThrow();
    await until(() => closed);
  });

  it("still reads and writes normally with a signal that never aborts", async () => {
    const objects = new Map<string, Uint8Array>();
    const server = createHttpServer((req, res) => {
      const key = decodeURIComponent((req.url ?? "").split("?")[0] ?? "");
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          objects.set(key, new Uint8Array(Buffer.concat(chunks)));
          res.writeHead(200).end();
        });
        return;
      }
      const body = objects.get(key);
      if (body === undefined) {
        res.writeHead(404, { "content-type": "application/xml" }).end("<Error><Code>NoSuchKey</Code></Error>");
        return;
      }
      res.writeHead(200, { "content-length": String(body.byteLength), "content-type": "application/octet-stream" }).end(body);
    });
    const store = storeAt(await listen(server));
    const signal = new AbortController().signal;
    await store.putObject("calls/a/status", Uint8Array.of(7, 8, 9), "application/octet-stream", signal);
    expect(objects.get("/agentvox-test/calls/a/status")).toEqual(Uint8Array.of(7, 8, 9));
    expect(await store.getObject("calls/a/status", 1024, signal)).toEqual(Uint8Array.of(7, 8, 9));
    expect(await store.getObject("calls/a/missing", 1024, signal)).toBeNull();
  });
});

/** Far more than loopback buffers, so a stand-in that stops reading stops the upload being taken. */
const LARGE_BODY_BYTES = 32 * 1024 * 1024;

/** A body of `bytes` whose pieces differ, so a reordered or dropped piece would show. */
function patterned(bytes: number): Uint8Array {
  const body = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) body[i] = (i * 31 + (i >> 14)) & 0xff;
  return body;
}

/** Sockets the paced stand-ins hold; destroyed after each test, since a paused one never closes itself. */
const heldSockets = new Set<Socket>();

afterEach(() => {
  for (const socket of heldSockets) socket.destroy();
  heldSockets.clear();
});

/**
 * A stand-in that reads each request in flowing mode, pausing `pauseMs` after every `burstBytes`
 * (a steady, slower-than-loopback link), answers `Expect: 100-continue` as S3 does, and answers 200
 * once the whole body has arrived. Once it has read `stopAfterBytes` it reads no more, as a bucket
 * that stalls mid-upload. It records what it received and how many connections it saw and saw
 * closed.
 */
async function pacedBucket(
  stopAfterBytes = Infinity,
  burstBytes = 256 * 1024,
  pauseMs = 25,
): Promise<{
  port: number;
  connections: () => number;
  closed: () => number;
  received: () => { headers: string; body: Buffer } | null;
}> {
  let connections = 0;
  let closed = 0;
  let received: { headers: string; body: Buffer } | null = null;
  const server = createTcpServer((socket) => {
    connections++;
    heldSockets.add(socket);
    let head = Buffer.alloc(0);
    let headers: string | null = null;
    let length = -1;
    const body: Buffer[] = [];
    let bodyBytes = 0;
    let got = 0;
    let sinceRest = 0;
    socket.on("data", (data: Buffer) => {
      got += data.byteLength;
      sinceRest += data.byteLength;
      let chunk = data;
      if (headers === null) {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) return;
        headers = head.subarray(0, end).toString("latin1");
        length = Number(/content-length: (\d+)/i.exec(headers)?.[1] ?? "-1");
        if (/expect: 100-continue/i.test(headers)) socket.write("HTTP/1.1 100 Continue\r\n\r\n");
        chunk = head.subarray(end + 4);
      }
      body.push(chunk);
      bodyBytes += chunk.byteLength;
      if (bodyBytes >= length) {
        received = { headers, body: Buffer.concat(body).subarray(0, length) };
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      if (got >= stopAfterBytes) {
        socket.pause();
        return;
      }
      if (sinceRest >= burstBytes) {
        sinceRest = 0;
        socket.pause();
        setTimeout(() => socket.resume(), pauseMs);
      }
    });
    // A dropped request resets the connection; the stand-in sees an error, then the close.
    socket.on("error", () => undefined);
    socket.on("close", () => {
      heldSockets.delete(socket);
      closed++;
    });
  });
  return { port: await listen(server), connections: () => connections, closed: () => closed, received: () => received };
}

/** Room for a 32 MB upload over the paced stand-in, a few seconds at most. */
const LARGE_UPLOAD_TEST_MS = 20_000;

describe("createS3Store watching a large upload's progress (unbounded store call bug)", () => {
  it("drops an upload the network stops taking once the idle bound passes, without retrying it", async () => {
    // Takes the first 4 MB, then nothing: the stall comes once the buffers fill.
    const bucket = await pacedBucket(4 * 1024 * 1024);
    const started = performance.now();
    const uploading = storeAt(bucket.port).putObject("calls/a/index.html", patterned(LARGE_BODY_BYTES), "text/html");
    await expect(uploading).rejects.toBeInstanceOf(UploadStalledError);
    expect(performance.now() - started).toBeGreaterThanOrEqual(IDLE_MS);
    expect(bucket.connections()).toBe(1);
  }, LARGE_UPLOAD_TEST_MS);

  it("never cuts an upload that keeps moving, however many idle bounds it takes", async () => {
    // About 10 MB/s: the upload outlasts several idle bounds but the network never stops taking it.
    const bucket = await pacedBucket();
    const body = patterned(LARGE_BODY_BYTES);
    const started = performance.now();
    await storeAt(bucket.port).putObject("calls/a/index.html", body, "text/html");
    expect(performance.now() - started).toBeGreaterThan(3 * IDLE_MS);
    const received = bucket.received();
    expect(received?.body.equals(body)).toBe(true);
    // The wire is a plain body with its CRC32, as for a body sent whole, not re-framed in chunks.
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(body));
    expect(received?.headers).toMatch(new RegExp(`x-amz-checksum-crc32: ${checksum.toString("base64")}`, "i"));
    expect(received?.headers).not.toMatch(/aws-chunked/i);
  }, LARGE_UPLOAD_TEST_MS);

  it("drops a moving upload when its signal aborts", async () => {
    const bucket = await pacedBucket(Infinity, 64 * 1024, 100);
    const uploading = storeAt(bucket.port).putObject("calls/a/index.html", patterned(LARGE_BODY_BYTES), "text/html", AbortSignal.timeout(ABORT_AFTER_MS));
    await expect(uploading).rejects.toThrow();
    expect(bucket.connections()).toBe(1);
    await until(() => bucket.closed() === 1);
  }, LARGE_UPLOAD_TEST_MS);

  it.each([
    [503, 2],
    [500, 2],
    [403, 1],
  ])("after a %i from the bucket, makes %i attempts in all", async (status, attempts) => {
    let requests = 0;
    const server = createHttpServer((req, res) => {
      requests++;
      req.resume();
      req.on("end", () => {
        if (requests === 1) res.writeHead(status, { "content-type": "application/xml" }).end("<Error><Code>Refused</Code></Error>");
        else res.writeHead(200).end();
      });
    });
    const uploading = storeAt(await listen(server)).putObject("calls/a/index.html", patterned(UPLOAD_CHUNK_BYTES * 4), "text/html");
    if (attempts === 1) await expect(uploading).rejects.toThrow();
    else await expect(uploading).resolves.toBeUndefined();
    expect(requests).toBe(attempts);
  });
});
