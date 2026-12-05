/**
 * A phone-link mailbox for one loop run, in LocalStack: a bucket of the run's own, the mailbox
 * store the bridge is given for it, a record of what was uploaded, and the bucket's deletion.
 *
 * The bridge's own store reaches S3 through the AWS SDK's default client: virtual-hosted bucket
 * names, the default credential chain, Node's bundled certificate authorities. None of that fits
 * a LocalStack on the LAN, whose certificate is signed by a local authority and whose hostname
 * does not cover `<bucket>.<host>`. So the run builds its own client (path-style, LocalStack's
 * dummy credentials, the system's certificate authorities) and hands the bridge a store over it,
 * through the bridge's `mailboxStore` seam. Where the checkout's `createS3Store` takes a client
 * (its test seam for an S3-compatible server), the store is the product's own over that client;
 * an older checkout's ignores a client, so the run uses an equivalent store of its own there.
 *
 * Invariants:
 *  - It only ever talks to an endpoint that answers as LocalStack (`/_localstack/health`), never
 *    to AWS, with dummy credentials only: no real bucket, credential or `.env` value is used.
 *  - Everything it creates lives in one bucket named for the run, which {@link LocalstackMailbox.destroy}
 *    empties (every version and delete marker) and deletes.
 *  - The only buckets it deletes besides its own are earlier runs' (named as `runBucketName`
 *    names them) older than an hour, left by a run killed before teardown; each run sweeps them
 *    first and reports what it swept.
 *
 * @see https://docs.localstack.cloud/aws/services/s3/ (path-style addressing, dummy credentials)
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/versioning-workflows.html
 */
import { errorMessage } from "../../src/util/error-message.js";
import { randomBytes } from "node:crypto";
import { Agent, get } from "node:https";
import { createRequire } from "node:module";
import { join } from "node:path";
import { getCACertificates } from "node:tls";
import { pathToFileURL } from "node:url";
import type * as S3 from "@aws-sdk/client-s3";
import type * as Presigner from "@aws-sdk/s3-request-presigner";

/**
 * The bridge's mailbox store, in the widest form any checkout's takes: a write resolves the
 * version S3 assigned, and a GET presign may name a version. A checkout with a narrower contract
 * ignores what it does not use, so one store serves every checkout the loop runs.
 *
 * @see ../../src/mailbox/s3-store.ts (`MailboxStore`, which this mirrors)
 */
export interface MailboxStore {
  putObject(key: string, body: Uint8Array, contentType: string): Promise<string | null>;
  getObject(key: string, maxBytes: number): Promise<Uint8Array | null>;
  presign(method: "GET" | "PUT", key: string, ttlMs: number, contentType?: string, versionId?: string): Promise<string>;
  credentialExpiry(): Promise<Date | null>;
}

/** The variable that turns the phone-link scenarios on: LocalStack's endpoint URL. */
export const LOCALSTACK_ENDPOINT_ENV = "VOX_E2E_LOCALSTACK_ENDPOINT";

/** The region the run's bucket is made in; LocalStack accepts any. */
const REGION = "us-east-1";

/** LocalStack's documented dummy credentials. */
const DUMMY_CREDENTIALS = { accessKeyId: "test", secretAccessKey: "test" };

/** The LocalStack endpoint the run may use, or null when the phone-link scenarios are off. */
export function localstackEndpoint(env: NodeJS.ProcessEnv): URL | null {
  const raw = env[LOCALSTACK_ENDPOINT_ENV];
  if (raw === undefined || raw.trim() === "") return null;
  const url = new URL(raw);
  if (/(^|\.)amazonaws\.com(\.cn)?$/i.test(url.hostname)) throw new Error(`${LOCALSTACK_ENDPOINT_ENV} names AWS (${url.hostname}); the loop uses LocalStack only`);
  return url;
}

/**
 * The certificate authorities a LocalStack on the LAN is trusted through: Node's own and the
 * system's, which holds the local authority that signed it. Node's `fetch` uses only its own.
 */
const LAN_TRUST = new Agent({ ca: [...getCACertificates("default"), ...getCACertificates("system")], keepAlive: false });

/** GETs `url` over HTTPS with {@link LAN_TRUST}: the status and the body as text. */
export function getText(url: URL | string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = get(url, { agent: LAN_TRUST, timeout: 8000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error(`GET ${new URL(url).origin} timed out`)));
    req.on("error", reject);
  });
}

/** Refuses an endpoint that does not answer as LocalStack, before anything is written there. */
export async function proveLocalstack(endpoint: URL): Promise<string> {
  const res = await getText(new URL("/_localstack/health", endpoint));
  let s3: string | undefined;
  try {
    s3 = (JSON.parse(res.body) as { services?: Record<string, string> }).services?.["s3"];
  } catch {
    s3 = undefined;
  }
  if (res.status !== 200 || s3 === undefined) throw new Error(`${endpoint.origin} did not answer as LocalStack (HTTP ${String(res.status)}, s3 ${String(s3)})`);
  return `${endpoint.origin} answers as LocalStack (s3 ${s3})`;
}

/** A name for the run's bucket: lowercase, unique, and recognisably the loop's. */
export function runBucketName(): string {
  return `agentvox-e2e-${randomBytes(6).toString("hex")}`;
}

/** The names {@link runBucketName} makes, and only those: what a sweep may ever delete. */
const RUN_BUCKET = /^agentvox-e2e-[0-9a-f]{12}$/;

/**
 * How old a run's bucket must be before a later run sweeps it. A run lasts minutes and runs go
 * one at a time, so an hour-old bucket belongs to a run that was killed before its teardown.
 */
export const STALE_BUCKET_MS = 60 * 60_000;

/**
 * The buckets a run sweeps: the loop's own (named as {@link runBucketName} names them) created
 * more than {@link STALE_BUCKET_MS} before `now`. A bucket of unknown age is left alone.
 */
export function staleRunBuckets(buckets: readonly { readonly name: string; readonly created: Date | undefined }[], now: Date): string[] {
  return buckets.filter((b) => RUN_BUCKET.test(b.name) && b.created !== undefined && now.getTime() - b.created.getTime() > STALE_BUCKET_MS).map((b) => b.name);
}

/** What a run's sweep of earlier runs' buckets did. */
export interface Sweep {
  readonly swept: readonly string[];
  /** Buckets it meant to sweep and could not, each with why. */
  readonly failed: readonly string[];
}

/** One object the bridge wrote through the run's store. */
export interface Upload {
  readonly key: string;
  readonly contentType: string;
  /** The version S3 assigned to what was written, or null for an unversioned write. */
  readonly versionId: string | null;
  readonly bytes: number;
}

/** The phone page's link, as the bridge minted it, read apart. */
export interface PhoneLink {
  /** The presigned page URL without its fragment: what the phone fetches. */
  readonly pageUrl: URL;
  /** The page's object key in the bucket. */
  readonly key: string;
  /** The object version the URL names, or null when it names none. */
  readonly versionId: string | null;
}

/**
 * The call key a minted link carries in its `#m=<version>.<mailbox id>.<key>` fragment, or null
 * when it carries none. The key is the secret the phone and bridge seal with; the runner keeps it
 * only to check no record of the run holds it.
 */
export function phoneLinkKey(link: string): string | null {
  return /#m=[^.]+\.[^.]+\.([^.]+)$/.exec(link)?.[1] ?? null;
}

/** Reads a minted link apart: its page URL, the object it names, and the version, if pinned. */
export function readPhoneLink(link: string, bucket: string): PhoneLink {
  const url = new URL(link);
  url.hash = "";
  const path = decodeURIComponent(url.pathname);
  const prefix = `/${bucket}/`;
  if (!path.startsWith(prefix)) throw new Error(`the link's page is not in the run's bucket ${bucket} (path ${path})`);
  return { pageUrl: url, key: path.slice(prefix.length), versionId: url.searchParams.get("versionId") };
}

type S3Module = typeof S3;
type PresignerModule = typeof Presigner;
interface StoreModule {
  createS3Store: (opts: { bucket: string; region: string }, client?: S3.S3Client) => MailboxStore;
}

/** The run's LocalStack mailbox. */
export class LocalstackMailbox {
  readonly bucket: string;
  readonly region = REGION;
  readonly endpoint: URL;
  /** Which store the bridge was given: the checkout's own over the run's client, or the harness's. */
  readonly storeKind: "product" | "harness";
  /** Everything the bridge wrote, in order. */
  readonly uploads: Upload[] = [];
  /** What this run swept of earlier, killed runs' buckets before making its own. */
  readonly sweep: Sweep;
  readonly store: MailboxStore;
  readonly #s3: S3Module;
  readonly #client: S3.S3Client;

  private constructor(endpoint: URL, bucket: string, s3: S3Module, client: S3.S3Client, inner: MailboxStore, storeKind: "product" | "harness", sweep: Sweep) {
    this.endpoint = endpoint;
    this.sweep = sweep;
    this.bucket = bucket;
    this.#s3 = s3;
    this.#client = client;
    this.storeKind = storeKind;
    const uploads = this.uploads;
    this.store = {
      ...inner,
      async putObject(key, body, contentType) {
        // An older checkout's own store resolves nothing for a write.
        const versionId = (await inner.putObject(key, body, contentType)) as string | null | undefined;
        uploads.push({ key, contentType, versionId: versionId ?? null, bytes: body.byteLength });
        return versionId ?? null;
      },
    };
  }

  /**
   * Proves `endpoint` is LocalStack, sweeps the buckets earlier runs left there when they were
   * killed before teardown, makes the run's versioned bucket, and builds the store the bridge of
   * `checkout` is given.
   */
  static async create(checkout: string, endpoint: URL): Promise<LocalstackMailbox> {
    await proveLocalstack(endpoint);
    const require = createRequire(join(checkout, "packages/server/package.json"));
    const s3 = (await import(pathToFileURL(require.resolve("@aws-sdk/client-s3")).href)) as S3Module;
    const presigner = (await import(pathToFileURL(require.resolve("@aws-sdk/s3-request-presigner")).href)) as PresignerModule;
    const client = new s3.S3Client({
      region: REGION,
      endpoint: endpoint.origin,
      forcePathStyle: true,
      credentials: DUMMY_CREDENTIALS,
      // LocalStack on the LAN is signed by a local authority the system trusts and Node does not.
      requestHandler: { httpsAgent: LAN_TRUST },
    });
    const sweep = await sweepStale(s3, client, new Date());
    const bucket = runBucketName();
    await client.send(new s3.CreateBucketCommand({ Bucket: bucket }));
    try {
      // A versioned bucket is what lets a link pin the page copy it was minted for.
      await client.send(new s3.PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: "Enabled" } }));
      const opts = { bucket, region: REGION };
      const { createS3Store } = (await import(pathToFileURL(join(checkout, "packages/server/src/mailbox/s3-store.ts")).href)) as StoreModule;
      const product = createS3Store(opts, client);
      // A store that ignored the client presigns for AWS's own host; the run then uses its own.
      const honoursClient = new URL(await product.presign("GET", "probe", 60_000)).host === endpoint.host;
      const inner = honoursClient ? product : harnessStore(s3, presigner, client, bucket);
      return new LocalstackMailbox(endpoint, bucket, s3, client, inner, honoursClient ? "product" : "harness", sweep);
    } catch (err) {
      // The bucket is still empty: nothing was written to it yet.
      await client.send(new s3.DeleteBucketCommand({ Bucket: bucket })).catch(() => undefined);
      client.destroy();
      throw err;
    }
  }

  /** The bridge's mailbox configuration for this bucket. */
  get config(): { bucket: string; region: string } {
    return { bucket: this.bucket, region: this.region };
  }

  /** Writes `body` over `key` as a new version, as a later upload to the same key would. */
  async overwrite(key: string, body: string, contentType: string): Promise<string | null> {
    const res = await this.#client.send(new this.#s3.PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
    return res.VersionId ?? null;
  }

  /** Every version of `key` the bucket holds, newest first. */
  async versionsOf(key: string): Promise<string[]> {
    const res = await this.#client.send(new this.#s3.ListObjectVersionsCommand({ Bucket: this.bucket, Prefix: key }));
    return (res.Versions ?? []).filter((v) => v.Key === key).map((v) => v.VersionId ?? "");
  }

  /** Empties the bucket of every version and delete marker, then deletes it. */
  destroy(): Promise<void> {
    return emptyAndDelete(this.#s3, this.#client, this.bucket);
  }

  /** Whether the run's bucket is gone. */
  async gone(): Promise<boolean> {
    try {
      await this.#client.send(new this.#s3.HeadBucketCommand({ Bucket: this.bucket }));
      return false;
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 404) return true;
      throw err;
    }
  }

  close(): void {
    this.#client.destroy();
  }
}

/** Empties `bucket` of every version and delete marker, then deletes it. */
async function emptyAndDelete(s3: S3Module, client: S3.S3Client, bucket: string): Promise<void> {
  for (;;) {
    const res = await client.send(new s3.ListObjectVersionsCommand({ Bucket: bucket }));
    const objects = [...(res.Versions ?? []), ...(res.DeleteMarkers ?? [])].map((v) => ({ Key: v.Key ?? "", VersionId: v.VersionId }));
    if (objects.length === 0) break;
    await client.send(new s3.DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects, Quiet: true } }));
  }
  await client.send(new s3.DeleteBucketCommand({ Bucket: bucket }));
}

/**
 * Deletes the stale buckets of earlier runs ({@link staleRunBuckets}) on the LocalStack `client`
 * reaches, and nothing else. A bucket it cannot delete is reported, not fatal: it is an earlier
 * run's leftover and does not touch this run.
 */
async function sweepStale(s3: S3Module, client: S3.S3Client, now: Date): Promise<Sweep> {
  const listed = await client.send(new s3.ListBucketsCommand({}));
  const stale = staleRunBuckets((listed.Buckets ?? []).map((b) => ({ name: b.Name ?? "", created: b.CreationDate })), now);
  const swept: string[] = [];
  const failed: string[] = [];
  for (const name of stale) {
    try {
      await emptyAndDelete(s3, client, name);
      swept.push(name);
    } catch (err) {
      failed.push(`${name}: ${errorMessage(err)}`);
    }
  }
  return { swept, failed };
}

/**
 * The store for a checkout whose own ignores a client: the same contract (`MailboxStore`, its
 * widest form: version ids on write and on GET presigns), over the run's client.
 */
function harnessStore(s3: S3Module, presigner: PresignerModule, client: S3.S3Client, bucket: string): MailboxStore {
  return {
    async putObject(key, body, contentType) {
      const res = await client.send(new s3.PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
      const id = res.VersionId;
      return id === undefined || id === "" || id === "null" ? null : id;
    },
    async getObject(key, maxBytes) {
      try {
        const res = await client.send(new s3.GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${String(maxBytes)}` }));
        if (!res.Body) return null;
        const body = await res.Body.transformToByteArray();
        if (body.byteLength > maxBytes) throw new Error(`The object at ${key} is larger than ${String(maxBytes)} bytes`);
        return body;
      } catch (err) {
        const status = (err as { $metadata?: { httpStatusCode?: number }; name?: string }).$metadata?.httpStatusCode;
        if (status === 404) return null;
        if (status === 416) return new Uint8Array(0);
        throw err;
      }
    },
    presign(method, key, ttlMs, contentType, versionId) {
      const command =
        method === "PUT"
          ? new s3.PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType })
          : new s3.GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId });
      return presigner.getSignedUrl(client, command, { expiresIn: Math.floor(ttlMs / 1000) });
    },
    credentialExpiry() {
      return Promise.resolve(null);
    },
  };
}
