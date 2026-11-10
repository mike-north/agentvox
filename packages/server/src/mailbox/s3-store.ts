/**
 * Storage boundary for the S3 dead-drop mailbox.
 *
 * The bridge and the phone never talk directly; they exchange one sealed offer and one sealed answer
 * per call through a private S3 bucket. This module hides the AWS SDK behind {@link MailboxStore} so
 * the rest of the mailbox code can be tested against an in-memory fake. Unlike `crypto.ts` and
 * `link.ts` it is Node-only: it relies on the SDK's default credential chain.
 */
import {
  GetBucketLifecycleConfigurationCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type LifecycleRule as LifecycleRuleShape,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  describeReadFailure,
  type BucketSettings,
  type BucketVersioning,
  type LifecycleRule,
  type SettingRead,
} from "./bucket-report.js";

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

/** How long the doctor waits for S3 before reporting that it could not reach it. */
export const DOCTOR_S3_TIMEOUT_MS = 3_000;

/** Raised when a bounded S3 read outlasts its deadline; named so the report can say "timed out". */
class S3TimeoutError extends Error {
  constructor(ms: number) {
    super(`S3 did not answer within ${String(ms)} ms`);
    this.name = "TimeoutError";
  }
}

/** Races `work` against a deadline, so a hung credential lookup or connection cannot hold the report. */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new S3TimeoutError(ms));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Options for the doctor's bounded bucket reads. */
export interface BucketReadOptions {
  /** Test seam: the client to use instead of one built from the default credential chain. */
  readonly client?: S3Client;
  /** Deadline for the whole read; {@link DOCTOR_S3_TIMEOUT_MS} by default. */
  readonly timeoutMs?: number;
}

/**
 * Reads whether `bucket` keeps object versions. Needs `s3:GetBucketVersioning`. Bounded for
 * `vox doctor`, which a person or the agent is waiting on: one attempt, a connect and request
 * timeout, and an overall deadline that also covers credential lookup. Rejects with the SDK's
 * error (such as AccessDenied) or a `TimeoutError` when the answer cannot be had.
 */
export async function bucketVersioning(
  opts: S3StoreOptions,
  options: BucketReadOptions = {},
): Promise<BucketVersioning> {
  return boundedRead(opts, options, async (client) => {
    const res = await client.send(new GetBucketVersioningCommand({ Bucket: opts.bucket }));
    return res.Status === "Enabled" || res.Status === "Suspended" ? res.Status : "Unversioned";
  });
}

/**
 * Runs one read-only bucket call the way the doctor needs it: on a client that makes one attempt
 * with a connect and request timeout (or the injected one), under an overall deadline that also
 * covers credential lookup.
 */
async function boundedRead<T>(
  opts: S3StoreOptions,
  options: BucketReadOptions,
  read: (client: S3Client) => Promise<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DOCTOR_S3_TIMEOUT_MS;
  const client =
    options.client ??
    new S3Client({
      region: opts.region,
      maxAttempts: 1,
      requestHandler: { connectionTimeout: timeoutMs, requestTimeout: timeoutMs },
    });
  try {
    return await withDeadline(read(client), timeoutMs);
  } finally {
    if (options.client === undefined) client.destroy();
  }
}

/**
 * Reads `bucket`'s lifecycle rules, or null when it has no lifecycle configuration at all
 * (`NoSuchLifecycleConfiguration`). Needs `s3:GetLifecycleConfiguration`; any other failure
 * rejects with the SDK's error. Read-only, and bounded like {@link bucketVersioning}.
 */
export async function bucketLifecycleRules(
  opts: S3StoreOptions,
  options: BucketReadOptions = {},
): Promise<LifecycleRule[] | null> {
  return boundedRead(opts, options, async (client) => {
    try {
      const res = await client.send(new GetBucketLifecycleConfigurationCommand({ Bucket: opts.bucket }));
      return (res.Rules ?? []).map(toLifecycleRule);
    } catch (err) {
      if (typeof err === "object" && err !== null && (err as { name?: unknown }).name === "NoSuchLifecycleConfiguration") {
        return null;
      }
      throw err;
    }
  });
}

/** One SDK lifecycle rule reduced to the fields the documented rules are judged by. */
function toLifecycleRule(rule: LifecycleRuleShape): LifecycleRule {
  const filter = rule.Filter;
  const keyed = filter?.And ?? filter;
  const hasOtherFilter =
    filter !== undefined &&
    (filter.Tag !== undefined ||
      filter.ObjectSizeGreaterThan !== undefined ||
      filter.ObjectSizeLessThan !== undefined ||
      (filter.And?.Tags?.length ?? 0) > 0 ||
      filter.And?.ObjectSizeGreaterThan !== undefined ||
      filter.And?.ObjectSizeLessThan !== undefined);
  return {
    enabled: rule.Status === "Enabled",
    // A rule from before filters existed carries its prefix on the rule itself.
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- reading the legacy top-level Prefix of old rules
    prefix: hasOtherFilter ? null : (keyed?.Prefix ?? rule.Prefix ?? ""),
    ...(rule.Expiration?.Days === undefined ? {} : { expirationDays: rule.Expiration.Days }),
    ...(rule.Expiration?.ExpiredObjectDeleteMarker === undefined
      ? {}
      : { expiredObjectDeleteMarker: rule.Expiration.ExpiredObjectDeleteMarker }),
    ...(rule.NoncurrentVersionExpiration?.NoncurrentDays === undefined
      ? {}
      : { noncurrentDays: rule.NoncurrentVersionExpiration.NoncurrentDays }),
    ...(rule.NoncurrentVersionExpiration?.NewerNoncurrentVersions === undefined
      ? {}
      : { newerNoncurrentVersions: rule.NoncurrentVersionExpiration.NewerNoncurrentVersions }),
  };
}

/** Runs one read, keeping a failure as words (its class, and the permission when S3 refused). */
async function settled<T>(read: () => Promise<T>, permission: string): Promise<SettingRead<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (err) {
    return { ok: false, reason: describeReadFailure(err, permission) };
  }
}

/**
 * Reads the settings `vox doctor` reports about `opts`' bucket, versioning and lifecycle rules,
 * read-only and bounded, in parallel so one refused setting does not hide the other.
 */
export async function readBucketSettings(
  opts: S3StoreOptions,
  options: BucketReadOptions = {},
): Promise<BucketSettings> {
  const [versioning, lifecycle] = await Promise.all([
    settled(() => bucketVersioning(opts, options), "s3:GetBucketVersioning"),
    settled(() => bucketLifecycleRules(opts, options), "s3:GetLifecycleConfiguration"),
  ]);
  return { versioning, lifecycle };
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
 * Creates the real S3-backed store using the default AWS credential chain. `client` is a test seam
 * (for an S3-compatible server or a canned response); the product never passes one.
 */
export function createS3Store(opts: S3StoreOptions, client: S3Client = new S3Client({ region: opts.region })): MailboxStore {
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
