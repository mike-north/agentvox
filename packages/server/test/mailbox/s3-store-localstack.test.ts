/**
 * The real S3 store against an S3-compatible server (LocalStack), for what an in-memory fake cannot
 * show: the version id S3 returns for an upload, a presigned GET that names that version and keeps
 * serving it after the key is overwritten, and the unversioned bucket, which returns no version.
 *
 * It runs only when `VOX_TEST_S3_ENDPOINT` names a server (a LAN LocalStack, so never in CI), with
 * dummy credentials and a bucket of its own, deleted afterwards. The LAN server's certificate is
 * signed by a private CA, so run it with `NODE_OPTIONS=--use-system-ca`, for example:
 * `NODE_OPTIONS=--use-system-ca VOX_TEST_S3_ENDPOINT=https://localstack.s.huangnorth.lan pnpm test`.
 * Its first request can be slow against a cold server, so the tests allow 30 seconds. The server is
 * addressed path-style through a client the test builds; the product has no such setting.
 * LocalStack enforces no signatures or IAM, so this proves the version round trip, not that a real bucket's policy allows
 * `s3:GetObjectVersion`; findings here are LocalStack's, not AWS's.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html (x-amz-version-id)
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html (versionId)
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetBucketVersioning.html
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetBucketLifecycleConfiguration.html
 */
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  ListObjectVersionsCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketVersioningCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { missingLifecycleRules } from "../../src/mailbox/bucket-report.js";
import {
  bucketLifecycleRules,
  bucketVersioning,
  createS3Store,
  readBucketSettings,
} from "../../src/mailbox/s3-store.js";

const ENDPOINT = process.env["VOX_TEST_S3_ENDPOINT"];
const REGION = "us-east-1";
const KEY = "calls/m-test/index.html";
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe.skipIf(ENDPOINT === undefined)("the S3 store against an S3-compatible server", { timeout: 30_000 }, () => {
  const dummy = { accessKeyId: "test", secretAccessKey: "test" };
  let admin: S3Client;
  /** A client for the product code under test, pointed at the server path-style. */
  const clientFor = (): S3Client =>
    new S3Client({ region: REGION, endpoint: ENDPOINT ?? "", forcePathStyle: true, credentials: dummy });
  const buckets: string[] = [];

  beforeAll(() => {
    admin = clientFor();
  });

  afterAll(async () => {
    for (const Bucket of buckets) {
      const listed = await admin.send(new ListObjectVersionsCommand({ Bucket }));
      for (const v of [...(listed.Versions ?? []), ...(listed.DeleteMarkers ?? [])]) {
        await admin.send(new DeleteObjectCommand({ Bucket, Key: v.Key, VersionId: v.VersionId }));
      }
      await admin.send(new DeleteBucketCommand({ Bucket }));
    }
    admin.destroy();
  });

  async function newBucket(versioned: boolean): Promise<string> {
    const Bucket = `vox-test-${randomUUID().slice(0, 8)}`;
    await admin.send(new CreateBucketCommand({ Bucket }));
    buckets.push(Bucket);
    if (versioned) {
      await admin.send(
        new PutBucketVersioningCommand({ Bucket, VersioningConfiguration: { Status: "Enabled" } }),
      );
    }
    return Bucket;
  }

  async function fetchText(url: string): Promise<{ status: number; text: string }> {
    const res = await fetch(url);
    return { status: res.status, text: await res.text() };
  }

  it("returns a version id for an upload to a versioned bucket, and a pinned GET keeps serving that version after an overwrite", async () => {
    const bucket = await newBucket(true);
    const store = createS3Store({ bucket, region: REGION }, clientFor());

    const first = await store.putObject(KEY, bytes("first page"), "text/html; charset=utf-8");
    expect(first).toEqual(expect.any(String));
    const pinned = await store.presign("GET", KEY, 60_000, undefined, first ?? undefined);

    const second = await store.putObject(KEY, bytes("swapped page"), "text/html; charset=utf-8");
    expect(second).not.toBe(first);

    expect(await fetchText(pinned)).toEqual({ status: 200, text: "first page" });
    expect(await fetchText(await store.presign("GET", KEY, 60_000))).toEqual({ status: 200, text: "swapped page" });
    expect(await bucketVersioning({ bucket, region: REGION }, { client: clientFor() })).toBe("Enabled");
  });

  it("returns no version id on a bucket that was never versioned, and its link is the plain GET", async () => {
    const bucket = await newBucket(false);
    const store = createS3Store({ bucket, region: REGION }, clientFor());

    expect(await store.putObject(KEY, bytes("only page"), "text/html; charset=utf-8")).toBeNull();
    expect(await fetchText(await store.presign("GET", KEY, 60_000))).toEqual({ status: 200, text: "only page" });
    expect(await bucketVersioning({ bucket, region: REGION }, { client: clientFor() })).toBe("Unversioned");
  });

  it("reads back the guide's real lifecycle rules as applied, and a bucket with none as having none", async () => {
    const bare = await newBucket(false);
    const none = await bucketLifecycleRules({ bucket: bare, region: REGION }, { client: clientFor() });
    expect(none).toBeNull();
    expect(missingLifecycleRules(none)).toEqual(["expire-calls", "remove-expired-delete-markers"]);

    const bucket = await newBucket(true);
    await admin.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: bucket,
        LifecycleConfiguration: {
          Rules: [
            {
              ID: "expire-calls",
              Status: "Enabled",
              Filter: { Prefix: "calls/" },
              Expiration: { Days: 1 },
              NoncurrentVersionExpiration: { NoncurrentDays: 1 },
            },
            {
              ID: "remove-expired-delete-markers",
              Status: "Enabled",
              Filter: { Prefix: "calls/" },
              Expiration: { ExpiredObjectDeleteMarker: true },
            },
          ],
        },
      }),
    );
    const settings = await readBucketSettings({ bucket, region: REGION }, { client: clientFor() });
    expect(settings.versioning).toEqual({ ok: true, value: "Enabled" });
    expect(settings.lifecycle.ok && missingLifecycleRules(settings.lifecycle.value)).toEqual([]);
  });
});
