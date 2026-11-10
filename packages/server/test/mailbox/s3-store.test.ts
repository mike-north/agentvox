/**
 * Tests for the mailbox store boundary: environment configuration, the in-memory fake that other
 * mailbox tests rely on, and the real SDK-backed store's handling of a request the bucket never
 * finishes: an aborted signal must drop the request (the socket closes) and reject the call, so the
 * mailbox's bound on store calls frees what waits on it. Those run the real AWS SDK against local
 * servers on 127.0.0.1 standing in for S3; nothing leaves the machine.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/ShareObjectPreSignedURL.html
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html
 */
import { S3Client } from "@aws-sdk/client-s3";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ObjectTooLargeError, createS3Store, storeFromEnv, type MailboxStore } from "../../src/mailbox/s3-store.js";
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

/** The real SDK-backed store, sending to a stand-in for S3 on `port` with obviously fake credentials. */
function storeAt(port: number): MailboxStore {
  const client = new S3Client({
    region: "us-east-1",
    endpoint: `http://127.0.0.1:${String(port)}`,
    forcePathStyle: true,
    credentials: { accessKeyId: "AKIDFAKEFORTESTS", secretAccessKey: "fake-secret-for-tests" },
    maxAttempts: 1,
  });
  return createS3Store({ bucket: "agentvox-test", region: "us-east-1" }, client);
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
