/**
 * Storage boundary for the S3 dead-drop mailbox.
 *
 * The bridge and the phone never talk directly; they exchange one sealed offer and one sealed answer
 * per call through a private S3 bucket. This module hides the AWS SDK behind {@link MailboxStore} so
 * the rest of the mailbox code can be tested against an in-memory fake. Unlike `crypto.ts` and
 * `link.ts` it is Node-only: it relies on the SDK's default credential chain.
 *
 * It sets no total time limit of its own (the mailbox bounds every call, see `bounded-store.ts`,
 * and aborts the signal, which drops the request), but it does watch a large upload for progress:
 * one that stops being taken by the network for {@link UPLOAD_IDLE_TIMEOUT_MS} fails with
 * {@link UploadStalledError}, while one still moving is never cut. Node reports progress only as
 * bytes handed to the operating system, so the last part of an upload the system has already
 * buffered (a few hundred KB on a real link, several MB on loopback) is covered by the caller's
 * total bound alone.
 */
import { GetObjectCommand, PutObjectCommand, S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { crc32 } from "node:zlib";

/** Narrow view of the S3 operations the mailbox needs; implemented by the SDK and by test fakes. */
export interface MailboxStore {
  /**
   * Writes `body` at `key`, replacing any existing object. When `signal` aborts, the request is
   * dropped and the call rejects.
   */
  putObject(key: string, body: Uint8Array, contentType: string, signal?: AbortSignal): Promise<void>;
  /**
   * Reads the object at `key`, or resolves null when it does not exist. Never holds more than
   * `maxBytes + 1` bytes of it: an object larger than `maxBytes` rejects with
   * {@link ObjectTooLargeError}, so whoever can write the key cannot make the reader download an
   * arbitrarily large body. When `signal` aborts, the request (or the body still downloading) is
   * dropped and the call rejects.
   */
  getObject(key: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array | null>;
  /**
   * Returns a presigned URL for `method` on `key`, valid for `ttlMs`. PUT URLs bind `contentType`
   * so the signed header matches what the holder sends.
   */
  presign(method: "GET" | "PUT", key: string, ttlMs: number, contentType?: string): Promise<string>;
  /** When the signing credentials expire, or null if they do not or cannot be determined. */
  credentialExpiry(): Promise<Date | null>;
}

/** Where the mailbox lives: one private bucket in one region. */
export interface S3StoreOptions {
  /** Name of the private bucket holding mailbox objects. */
  readonly bucket: string;
  /** AWS region of the bucket. */
  readonly region: string;
}

/**
 * How long an upload may go with the network taking none of its bytes before it is dropped as
 * stalled. A link slower than one {@link UPLOAD_CHUNK_BYTES} chunk in this time (about 26 kbit/s)
 * is too slow to carry a call anyway; anything faster keeps the upload alive however long it takes.
 */
export const UPLOAD_IDLE_TIMEOUT_MS = 5000;

/**
 * Size of the pieces a large upload is handed to the network in, so its progress can be watched.
 * A body no larger than one piece is sent whole, as before, with the SDK's own retries.
 */
export const UPLOAD_CHUNK_BYTES = 16 * 1024;

/**
 * How many times a watched upload is tried. The SDK does not retry a body it streams, so the store
 * retries what the SDK would have: a server error, throttling or a dropped connection.
 */
const UPLOAD_ATTEMPTS = 3;

/** Pause before the second attempt of a watched upload; doubled for the third. */
const UPLOAD_RETRY_DELAY_MS = 100;

/**
 * An SDK logger that says nothing. The SDK otherwise prints to the console whenever a streamed
 * upload fails; the mailbox reports every store failure through its own events.
 */
const SILENT_LOGGER = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

/** An upload the network took none of for the idle bound; it was dropped, not answered. */
export class UploadStalledError extends Error {
  constructor(idleMs: number) {
    super(`the bucket took none of an upload for ${String(idleMs / 1000)} s`);
    this.name = "UploadStalledError";
  }
}

/** The object at a key is larger than the reader's cap; its body was not (fully) downloaded. */
export class ObjectTooLargeError extends Error {
  constructor(key: string, maxBytes: number) {
    super(`The object at ${key} is larger than ${String(maxBytes)} bytes`);
    this.name = "ObjectTooLargeError";
  }
}

/** Whether `err` is S3's answer to a byte range on an empty object (416), which holds no body. */
function isEmptyRange(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return e.name === "InvalidRange" || e.$metadata?.httpStatusCode === 416;
}

/**
 * Whether a failed attempt of a watched upload is worth another: what the SDK's standard retry
 * strategy retries for a body it can resend (a server error, throttling, a dropped connection).
 */
function isRetryableUpload(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: unknown; $retryable?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const status = e.$metadata?.httpStatusCode;
  if (typeof status === "number" && (status >= 500 || status === 429)) return true;
  if (e.$retryable !== undefined && e.$retryable !== null && e.$retryable !== false) return true;
  return e.code === "ECONNRESET" || e.code === "EPIPE" || e.code === "ETIMEDOUT";
}

/** The base64 CRC32 of `body`, as S3's `x-amz-checksum-crc32` header carries it. */
function crc32Base64(body: Uint8Array): string {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, crc32(body));
  return Buffer.from(bytes).toString("base64");
}

/** Whether `err` is S3's "object does not exist" outcome. */
function isNotFound(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404;
}

/**
 * How a test reaches a local stand-in for S3: client settings laid over the store's own (an
 * endpoint, fake credentials), and a shorter idle bound so a stall shows in milliseconds.
 */
export interface S3StoreWiring {
  readonly client?: S3ClientConfig;
  readonly uploadIdleMs?: number;
}

/**
 * Creates the real S3-backed store: a client for `opts.region` on the default AWS credential
 * chain, with `wiring` laid over it only by tests.
 */
export function createS3Store(opts: S3StoreOptions, wiring: S3StoreWiring = {}): MailboxStore {
  const client = new S3Client({ region: opts.region, logger: SILENT_LOGGER, ...wiring.client });
  const idleMs = wiring.uploadIdleMs ?? UPLOAD_IDLE_TIMEOUT_MS;
  const { bucket } = opts;

  /** One attempt of a watched upload: `body` in pieces, dropped once the network stops taking them. */
  async function sendWatched(key: string, body: Uint8Array, contentType: string, checksum: string, signal?: AbortSignal): Promise<void> {
    const stall = new AbortController();
    let idle: ReturnType<typeof setTimeout> | undefined;
    const watch = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        stall.abort(new UploadStalledError(idleMs));
      }, idleMs);
    };
    // Each piece is pulled only once the socket has taken the one before it, so a pull is progress.
    // Once the last is pulled, what is left is the system's buffer and S3's answer.
    const pieces = function* (): Generator<Uint8Array> {
      for (let at = 0; at < body.byteLength; at += UPLOAD_CHUNK_BYTES) {
        watch();
        yield body.subarray(at, at + UPLOAD_CHUNK_BYTES);
      }
      clearTimeout(idle);
    };
    watch();
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: Readable.from(pieces(), { objectMode: false }),
          ContentLength: body.byteLength,
          // Given up front, so the SDK sends the body as is rather than re-framing it to append one.
          ChecksumCRC32: checksum,
          ContentType: contentType,
        }),
        { abortSignal: signal === undefined ? stall.signal : AbortSignal.any([signal, stall.signal]) },
      );
    } catch (err) {
      if (stall.signal.aborted) throw stall.signal.reason as Error;
      throw err;
    } finally {
      clearTimeout(idle);
    }
  }

  return {
    async putObject(key, body, contentType, signal) {
      if (body.byteLength <= UPLOAD_CHUNK_BYTES) {
        await client.send(
          new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }),
          signal === undefined ? {} : { abortSignal: signal },
        );
        return;
      }
      const checksum = crc32Base64(body);
      for (let attempt = 1; ; attempt++) {
        try {
          await sendWatched(key, body, contentType, checksum, signal);
          return;
        } catch (err) {
          if (attempt >= UPLOAD_ATTEMPTS || signal?.aborted === true || !isRetryableUpload(err)) throw err;
          await sleep(UPLOAD_RETRY_DELAY_MS * 2 ** (attempt - 1), undefined, signal === undefined ? {} : { signal });
        }
      }
    },
    async getObject(key, maxBytes, signal) {
      try {
        // Ask for one byte past the cap: getting it back proves the object is over the cap without
        // downloading the rest of it, so the body read below is at most `maxBytes + 1` bytes.
        // The signal also covers the body: aborting destroys the request, which ends its stream.
        const res = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${String(maxBytes)}` }),
          signal === undefined ? {} : { abortSignal: signal },
        );
        if (!res.Body) return null;
        const body = await res.Body.transformToByteArray();
        if (body.byteLength > maxBytes) throw new ObjectTooLargeError(key, maxBytes);
        return body;
      } catch (err) {
        if (isNotFound(err)) return null;
        if (isEmptyRange(err)) return new Uint8Array(0);
        throw err;
      }
    },
    presign(method, key, ttlMs, contentType) {
      const command =
        method === "PUT"
          ? new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType })
          : new GetObjectCommand({ Bucket: bucket, Key: key });
      return getSignedUrl(client, command, { expiresIn: Math.floor(ttlMs / 1000) });
    },
    async credentialExpiry() {
      try {
        const creds = await client.config.credentials();
        return creds.expiration ?? null;
      } catch {
        // Unresolvable credentials surface on the first real call instead.
        return null;
      }
    },
  };
}

/**
 * Reads mailbox configuration from the environment; null (mailbox disabled) unless both
 * `VOX_MAILBOX_BUCKET` and `AWS_REGION` are non-empty.
 */
export function storeFromEnv(env: NodeJS.ProcessEnv): S3StoreOptions | null {
  const bucket = env["VOX_MAILBOX_BUCKET"];
  const region = env["AWS_REGION"];
  if (!bucket || !region) return null;
  return { bucket, region };
}
