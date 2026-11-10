/**
 * Storage boundary for the S3 dead-drop mailbox.
 *
 * The bridge and the phone never talk directly; they exchange one sealed offer and one sealed answer
 * per call through a private S3 bucket. This module hides the AWS SDK behind {@link MailboxStore} so
 * the rest of the mailbox code can be tested against an in-memory fake. Unlike `crypto.ts` and
 * `link.ts` it is Node-only: it relies on the SDK's default credential chain.
 */
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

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

/** Whether `err` is S3's "object does not exist" outcome. */
function isNotFound(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404;
}

/**
 * Creates the real S3-backed store. By default it sends through a client for `opts.region` on the
 * default AWS credential chain; a test passes its own `client` to reach a local stand-in for S3.
 * It sets no time limit of its own: the mailbox bounds every call (see `bounded-store.ts`) and
 * aborts the signal, which drops the request.
 */
export function createS3Store(opts: S3StoreOptions, client: S3Client = new S3Client({ region: opts.region })): MailboxStore {
  const { bucket } = opts;
  return {
    async putObject(key, body, contentType, signal) {
      await client.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }),
        signal === undefined ? {} : { abortSignal: signal },
      );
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
