/**
 * Storage boundary for the S3 dead-drop mailbox.
 *
 * The bridge and the phone never talk directly; they exchange one sealed offer and one sealed answer
 * per call through a private S3 bucket. This module hides the AWS SDK behind {@link MailboxStore} so
 * the rest of the mailbox code can be tested against an in-memory fake. Unlike `crypto.ts` and
 * `link.ts` it is Node-only: it relies on the SDK's default credential chain.
 */
import {
  GetBucketVersioningCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

/** Narrow view of the S3 operations the mailbox needs; implemented by the SDK and by test fakes. */
export interface MailboxStore {
  /**
   * Writes `body` at `key`, replacing any existing object. Resolves the version id S3 assigned to
   * what was written, or null when the bucket keeps no versions (S3 returns none, or the literal
   * `null`, for a bucket that was never versioned or has suspended it).
   */
  putObject(key: string, body: Uint8Array, contentType: string): Promise<string | null>;
  /**
   * Reads the object at `key`, or resolves null when it does not exist. Never holds more than
   * `maxBytes + 1` bytes of it: an object larger than `maxBytes` rejects with
   * {@link ObjectTooLargeError}, so whoever can write the key cannot make the reader download an
   * arbitrarily large body.
   */
  getObject(key: string, maxBytes: number): Promise<Uint8Array | null>;
  /**
   * Returns a presigned URL for `method` on `key`, valid for `ttlMs`. PUT URLs bind `contentType`
   * so the signed header matches what the holder sends. A GET given `versionId` names that exact
   * object version: a later write to the key makes a newer version and the URL keeps serving this
   * one. (S3 authorizes such a GET as `s3:GetObjectVersion`.)
   */
  presign(
    method: "GET" | "PUT",
    key: string,
    ttlMs: number,
    contentType?: string,
    versionId?: string,
  ): Promise<string>;
  /** When the signing credentials expire, or null if they do not or cannot be determined. */
  credentialExpiry(): Promise<Date | null>;
}

/** Whether a bucket keeps object versions, which is what lets a link pin the page it was minted for. */
export type BucketVersioning = "Enabled" | "Suspended" | "Unversioned";

/**
 * The shared client configuration. An S3-compatible endpoint named in `env` (`AWS_ENDPOINT_URL_S3`
 * or `AWS_ENDPOINT_URL`) is used and addressed path-style, since such servers do not answer on
 * `<bucket>.<host>` names. With neither set this is plain AWS S3.
 */
function clientConfig(region: string, env: NodeJS.ProcessEnv): S3ClientConfig {
  const endpoint = env["AWS_ENDPOINT_URL_S3"] ?? env["AWS_ENDPOINT_URL"];
  return endpoint ? { region, endpoint, forcePathStyle: true } : { region };
}

/**
 * Reads whether `bucket` keeps object versions. Needs `s3:GetBucketVersioning`; rejects with the
 * SDK's error (such as AccessDenied) when the answer cannot be had. Used by `vox doctor`, which
 * reads the bucket the way the bridge would, without touching the bridge.
 */
export async function bucketVersioning(
  opts: S3StoreOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BucketVersioning> {
  const client = new S3Client(clientConfig(opts.region, env));
  try {
    const res = await client.send(new GetBucketVersioningCommand({ Bucket: opts.bucket }));
    return res.Status === "Enabled" || res.Status === "Suspended" ? res.Status : "Unversioned";
  } finally {
    client.destroy();
  }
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

/** Creates the real S3-backed store using the default AWS credential chain. */
export function createS3Store(opts: S3StoreOptions, env: NodeJS.ProcessEnv = process.env): MailboxStore {
  const client = new S3Client(clientConfig(opts.region, env));
  const { bucket } = opts;
  return {
    async putObject(key, body, contentType) {
      const res = await client.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }),
      );
      const id = res.VersionId;
      return id === undefined || id === "" || id === "null" ? null : id;
    },
    async getObject(key, maxBytes) {
      try {
        // Ask for one byte past the cap: getting it back proves the object is over the cap without
        // downloading the rest of it, so the body read below is at most `maxBytes + 1` bytes.
        const res = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${String(maxBytes)}` }),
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
    presign(method, key, ttlMs, contentType, versionId) {
      const command =
        method === "PUT"
          ? new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType })
          : new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId });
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
