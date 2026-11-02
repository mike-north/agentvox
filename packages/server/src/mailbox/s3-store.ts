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
  /** Writes `body` at `key`, replacing any existing object. */
  putObject(key: string, body: Uint8Array, contentType: string): Promise<void>;
  /** Reads the object at `key`, or resolves null when it does not exist. */
  getObject(key: string): Promise<Uint8Array | null>;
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

/** Whether `err` is S3's "object does not exist" outcome. */
function isNotFound(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404;
}

/** Creates the real S3-backed store using the default AWS credential chain. */
export function createS3Store(opts: S3StoreOptions): MailboxStore {
  const client = new S3Client({ region: opts.region });
  const { bucket } = opts;
  return {
    async putObject(key, body, contentType) {
      await client.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }),
      );
    },
    async getObject(key) {
      try {
        const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return res.Body ? await res.Body.transformToByteArray() : null;
      } catch (err) {
        if (isNotFound(err)) return null;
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
 * `VOICE_CLAUDE_MAILBOX_BUCKET` and `AWS_REGION` are non-empty.
 */
export function storeFromEnv(env: NodeJS.ProcessEnv): S3StoreOptions | null {
  const bucket = env.VOICE_CLAUDE_MAILBOX_BUCKET;
  const region = env.AWS_REGION;
  if (!bucket || !region) return null;
  return { bucket, region };
}
