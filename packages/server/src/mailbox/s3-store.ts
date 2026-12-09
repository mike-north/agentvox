/**
 * Storage boundary for the S3 dead-drop mailbox.
 *
 * The bridge and the phone never talk directly; they exchange one sealed offer and one sealed answer
 * per call through a private bucket using the S3 API. The AWS SDK stays behind {@link MailboxStore}
 * and the bounded bucket reads. This Node-only module is loaded separately from CLI and MCP
 * commands that don't use storage. The SDK packages remain external to the bridge bundle.
 */
import { on } from "node:events";
import { Readable } from "node:stream";
import { optional } from "../util/optional.js";
import { withDeadline } from "../util/deadline.js";
import { isRecord } from "../util/record.js";
import {
  GetBucketLifecycleConfigurationCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type LifecycleRule as LifecycleRuleShape,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { fromIni } from "@aws-sdk/credential-provider-ini";
import { getDefaultRoleAssumerWithWebIdentity } from "@aws-sdk/nested-clients/sts";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import {
  describeReadFailure,
  type BucketSettings,
  type BucketVersioning,
  type LifecycleRule,
  type SettingRead,
} from "./bucket-report.js";
import { InsecureMailboxEndpointError } from "./link-failure.js";
import type { S3StoreOptions } from "./settings.js";

export { storeFromEnv, type S3StoreOptions } from "./settings.js";

/** Narrow view of the S3 operations the mailbox needs; implemented by the SDK and by test fakes. */
export interface MailboxStore {
  /**
   * Writes `body` at `key`, replacing any existing object. Resolves the version id S3 assigned to
   * what was written, or null when the bucket keeps no versions (S3 returns none, or the literal
   * `null`, for a bucket that was never versioned or has suspended it).
   */
  putObject(key: string, body: Uint8Array, contentType: string, signal?: AbortSignal): Promise<string | null>;
  /**
   * Reads the object at `key`, or resolves null when it does not exist. Consumes at most
   * `maxBytes + 1` bytes: an object larger than `maxBytes` rejects with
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
  /** When the signing credentials expire, or null if they do not; rejects if they cannot be resolved. */
  credentialExpiry(): Promise<Date | null>;
}

/** How long the doctor waits for storage before reporting that it could not reach it. */
export const DOCTOR_S3_TIMEOUT_MS = 3_000;

/** Raised when a bucket read outlasts its deadline; its name classifies the service as unreachable. */
class S3TimeoutError extends Error {
  constructor(ms: number) {
    super(`The storage service did not answer within ${String(ms)} ms`);
    this.name = "TimeoutError";
  }
}

/** Options for the doctor's bounded bucket reads. */
export interface BucketReadOptions {
  /** Test seam: the client to use instead of one built from the mailbox settings. */
  readonly client?: S3Client;
  /** Deadline for the whole read; {@link DOCTOR_S3_TIMEOUT_MS} by default. */
  readonly timeoutMs?: number;
}

/**
 * Reads whether `bucket` keeps object versions using `GetBucketVersioning`. R2 does not keep
 * versions. When its S3 endpoint reports NotImplemented, current-object expiry is sufficient.
 * A refused probe anywhere else leaves versioning unknown. One bounded attempt covers both
 * credential lookup and the request.
 * @see https://developers.cloudflare.com/r2/api/s3/api/ (GetBucketVersioning)
 */
export async function bucketVersioning(
  opts: S3StoreOptions,
  options: BucketReadOptions = {},
): Promise<BucketVersioning> {
  return boundedRead(opts, options, async (client) => {
    const command = new GetBucketVersioningCommand({ Bucket: opts.bucket });
    const probe = { hostname: "" };
    command.middlewareStack.add((next) => (args) => {
      // Identify the service answering the probe, including endpoints resolved by the SDK.
      const host = isRecord(args.request) ? args.request["hostname"] : undefined;
      if (typeof host === "string") probe.hostname = host;
      return next(args);
    }, { step: "deserialize", name: "identifyVersioningService" });
    try {
      const res = await client.send(command);
      return res.Status === "Enabled" || res.Status === "Suspended" ? res.Status : "Unversioned";
    } catch (err) {
      if (
        /\.r2\.cloudflarestorage\.com\.?$/i.test(probe.hostname) &&
        isRecord(err) && (err["name"] === "NotImplemented" || err["code"] === "NotImplemented")
      ) {
        return "Unsupported";
      }
      throw err;
    }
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
  const client = options.client ?? createMailboxClient(opts, timeoutMs);
  try {
    return await withDeadline(read(client), timeoutMs, () => new S3TimeoutError(timeoutMs));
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
    ...optional({
      expirationDays: rule.Expiration?.Days,
      expiredObjectDeleteMarker: rule.Expiration?.ExpiredObjectDeleteMarker,
      noncurrentDays: rule.NoncurrentVersionExpiration?.NoncurrentDays,
      newerNoncurrentVersions: rule.NoncurrentVersionExpiration?.NewerNoncurrentVersions,
    }),
  };
}

/** Runs one read, keeping only a safe description of any storage failure. */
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

/** Discards SDK diagnostics so only classified storage messages reach the user. */
const discardSdkDiagnostic = (): void => undefined;

/** Refuses plaintext at the transport boundary shared by the mailbox and its AWS auth clients. */
class MailboxHttpsHandler extends NodeHttpHandler {
  override handle(...args: Parameters<NodeHttpHandler["handle"]>): ReturnType<NodeHttpHandler["handle"]> {
    if (args[0].protocol !== "https:") return Promise.reject(new InsecureMailboxEndpointError());
    return super.handle(...args);
  }
}

/**
 * Restricts the SDK clients that exchange a named profile's credentials with AWS services.
 * They use their own AWS endpoints. The mailbox endpoint belongs only to the S3 client.
 */
function namedProfileOptions(profile: string, region: string, requestHandler: MailboxHttpsHandler): S3ClientConfig {
  const logger = { debug: discardSdkDiagnostic, info: discardSdkDiagnostic, warn: discardSdkDiagnostic, error: discardSdkDiagnostic };
  const clientConfig = { ignoreConfiguredEndpointUrls: true, requestHandler, logger };
  const parentClientConfig = { region, requestHandler, logger };
  return {
    ...clientConfig,
    credentials: fromIni({
      profile,
      clientConfig,
      parentClientConfig,
      // fromIni forwards clientConfig for role, SSO and sign-in clients. Its web identity path
      // forwards a supplied role assumer, so use the SDK's assumer with the same restrictions.
      roleAssumerWithWebIdentity: getDefaultRoleAssumerWithWebIdentity({ ...clientConfig, parentClientConfig }),
    }),
  };
}

/**
 * Shares endpoint and credential selection across uploads, presigning and bucket checks.
 * A mailbox profile selects only that profile's credential provider. In that mode the endpoint
 * is either the origin selected for the mailbox or the regional S3 default. An ambient SDK
 * endpoint must not receive requests signed with the separate mailbox identity.
 *
 * @see https://docs.aws.amazon.com/sdkref/latest/guide/feature-ss-endpoints.html
 * @see https://developers.cloudflare.com/r2/api/s3/api/ (checksum types)
 */
function createMailboxClient(opts: S3StoreOptions, timeoutMs?: number): S3Client {
  const timeouts = timeoutMs === undefined ? undefined : { connectionTimeout: timeoutMs, requestTimeout: timeoutMs };
  const client = new S3Client({
    region: opts.region,
    ...(timeoutMs === undefined ? {} : { maxAttempts: 1 }),
    ...(opts.profile === undefined
      ? optional({ requestHandler: timeouts })
      : namedProfileOptions(opts.profile, opts.region, new MailboxHttpsHandler(timeouts))),
    ...optional({ endpoint: opts.endpoint }),
    // The browser supplies sealed bytes after signing, so the SDK cannot checksum the PUT body.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  // The SDK can resolve its own endpoint when none is supplied. Check the serialized request
  // before both transmission and the presigner's interception of the signing step.
  client.middlewareStack.add((next) => (args) => {
    if (!isRecord(args.request) || args.request["protocol"] !== "https:") {
      return Promise.reject(new InsecureMailboxEndpointError());
    }
    return next(args);
  }, { step: "build", name: "requireMailboxHttps" });
  return client;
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
 * Reads at most `limit` bytes from a Node S3 response, even if the endpoint ignored Range.
 * The readable pull returns fewer bytes at EOF. Destroying the stream releases the connection
 * as soon as the caller has enough bytes to decide whether the body fits.
 */
async function readObjectPrefix(body: Readable, limit: number): Promise<Uint8Array> {
  try {
    for await (const _ of on(body, "readable", { close: ["end", "close"] })) {
      const bytes: unknown = body.read(limit);
      if (Buffer.isBuffer(bytes)) return bytes;
    }
    if (body.readableEnded) return Buffer.alloc(0);
    throw new Error("The storage response ended before the object was read.");
  } finally {
    body.destroy();
  }
}

/**
 * Creates the storage client for the configured bucket. An injected client is a test seam for
 * a fixture endpoint or a canned response.
 */
export function createS3Store(opts: S3StoreOptions, client: S3Client = createMailboxClient(opts)): MailboxStore {
  const { bucket } = opts;
  return {
    async putObject(key, body, contentType, abortSignal) {
      const res = await client.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }),
        optional({ abortSignal }),
      );
      const id = res.VersionId;
      return id === undefined || id === "" || id === "null" ? null : id;
    },
    async getObject(key, maxBytes) {
      try {
        // One byte beyond the cap proves the object is too large. Enforce the same bound even
        // when a compatible service answers with the full object.
        const res = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${String(maxBytes)}` }),
        );
        if (!res.Body) return null;
        if (!(res.Body instanceof Readable)) throw new TypeError("Expected a Node storage response stream.");
        const body = await readObjectPrefix(res.Body, maxBytes + 1);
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
      return getSignedUrl(client, command, {
        expiresIn: Math.floor(ttlMs / 1000),
        ...(method === "PUT" && contentType !== undefined ? { signableHeaders: new Set(["content-type"]) } : {}),
      });
    },
    async credentialExpiry() {
      const creds = await client.config.credentials();
      return creds.expiration ?? null;
    },
  };
}
