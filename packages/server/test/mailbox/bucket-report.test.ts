/**
 * Tests for the report lines about the phone link's bucket, and for the judgment of which
 * documented lifecycle rules a bucket lacks. The documented rules are read from the setup guide's
 * own `lifecycle.json`, so the guide and the check cannot drift apart: the guide's rules must be
 * judged applied, and dropping either must be noticed.
 *
 * @see ../../../../docs/phone-link.md ("Bucket setup")
 * @see https://developers.cloudflare.com/r2/api/s3/api/ (GetBucketVersioning)
 * @see https://developers.cloudflare.com/r2/api/tokens/#s3-api-credentials
 * @see https://developers.cloudflare.com/workers/wrangler/commands/r2/#r2-bucket-lifecycle-list
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/intro-lifecycle-rules.html
 */
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { S3Client } from "@aws-sdk/client-s3";
import type { NodeHttpHandler } from "@smithy/node-http-handler";
import { describe, expect, it } from "vitest";
import {
  bucketReportLines,
  describeReadFailure,
  missingLifecycleRules,
  type BucketSettings,
  type LifecycleRule,
} from "../../src/mailbox/bucket-report.js";
import { readBucketSettings } from "../../src/mailbox/s3-store.js";

interface GuideRule {
  ID: string;
  Status: string;
  Filter: { Prefix: string };
  Expiration?: { Days?: number; ExpiredObjectDeleteMarker?: boolean };
  NoncurrentVersionExpiration?: { NoncurrentDays: number };
}

/** The rules in the guide's `lifecycle.json` block, as the guide prints them. */
function guideRules(): GuideRule[] {
  const doc = readFileSync(new URL("../../../../docs/phone-link.md", import.meta.url), "utf8");
  const block = /```json\n(\{\s*"Rules":[\s\S]*?\n\})\n```/.exec(doc)?.[1];
  if (block === undefined) throw new Error("lifecycle.json block not found in docs/phone-link.md");
  return (JSON.parse(block) as { Rules: GuideRule[] }).Rules;
}

const asRule = (g: GuideRule): LifecycleRule => ({
  enabled: g.Status === "Enabled",
  prefix: g.Filter.Prefix,
  ...(g.Expiration?.Days === undefined ? {} : { expirationDays: g.Expiration.Days }),
  ...(g.Expiration?.ExpiredObjectDeleteMarker === undefined
    ? {}
    : { expiredObjectDeleteMarker: g.Expiration.ExpiredObjectDeleteMarker }),
  ...(g.NoncurrentVersionExpiration === undefined ? {} : { noncurrentDays: g.NoncurrentVersionExpiration.NoncurrentDays }),
});

/** Serves bucket settings through the real SDK without sending storage requests over the network. */
function bucketClient(endpoint: string, lifecycleError?: { readonly status: number; readonly code?: string }) {
  const queries: string[] = [];
  const client = new S3Client({
    region: "auto",
    endpoint,
    maxAttempts: 1,
    credentials: { accessKeyId: "fake-id", secretAccessKey: "fake-secret" },
    requestHandler: {
      handle: (request: Parameters<NodeHttpHandler["handle"]>[0]) => {
        const versioning = Object.hasOwn(request.query, "versioning");
        queries.push(versioning ? "versioning" : "lifecycle");
        const failure = versioning ? { status: 501, code: "NotImplemented" } : lifecycleError;
        const xml = failure === undefined
          ? '<LifecycleConfiguration><Rule><Status>Enabled</Status><Filter><Prefix>calls/</Prefix></Filter><Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>'
          : `<Error>${failure.code === undefined ? "" : `<Code>${failure.code}</Code>`}<Message>fake-bucket at ${endpoint}</Message></Error>`;
        return Promise.resolve({
          response: { statusCode: failure?.status ?? 200, headers: {}, body: Readable.from([Buffer.from(xml)]) },
        });
      },
    },
  });
  return { client, queries };
}

describe("missingLifecycleRules", () => {
  it("finds nothing missing when the guide's own rules are applied", () => {
    expect(missingLifecycleRules(guideRules().map(asRule))).toEqual([]);
  });

  it("names each guide rule when it alone is dropped", () => {
    const [first, second] = guideRules().map(asRule);
    if (first === undefined || second === undefined) throw new Error("the guide documents two rules");
    expect(missingLifecycleRules([second])).toEqual(["expire-calls"]);
    expect(missingLifecycleRules([first])).toEqual(["remove-expired-delete-markers"]);
  });

  it("names both when the bucket has no lifecycle configuration", () => {
    expect(missingLifecycleRules(null)).toEqual(["expire-calls", "remove-expired-delete-markers"]);
    expect(missingLifecycleRules([])).toEqual(["expire-calls", "remove-expired-delete-markers"]);
  });

  it("accepts a whole-bucket rule, which covers calls/", () => {
    const rules = guideRules().map(asRule).map((r) => ({ ...r, prefix: "" }));
    expect(missingLifecycleRules(rules)).toEqual([]);
  });

  it("rejects a disabled rule, one on another prefix, one tag-filtered, and one that expires too late", () => {
    const [expire] = guideRules().map(asRule) as [LifecycleRule];
    expect(missingLifecycleRules([{ ...expire, enabled: false }])).toContain("expire-calls");
    expect(missingLifecycleRules([{ ...expire, prefix: "other/" }])).toContain("expire-calls");
    expect(missingLifecycleRules([{ ...expire, prefix: null }])).toContain("expire-calls");
    expect(missingLifecycleRules([{ ...expire, expirationDays: 7 }])).toContain("expire-calls");
    expect(missingLifecycleRules([{ ...expire, noncurrentDays: 30 }])).toContain("expire-calls");
    const { noncurrentDays: _dropped, ...withoutNoncurrent } = expire;
    expect(missingLifecycleRules([withoutNoncurrent])).toContain("expire-calls");
  });
});

describe("missingLifecycleRules, per action", () => {
  const [expire] = guideRules().map(asRule) as [LifecycleRule];
  const markers: LifecycleRule = { enabled: true, prefix: "calls/", expiredObjectDeleteMarker: true };

  it.each(["calls", "c", ""])("counts a rule on the broader prefix %j, which covers every key under calls/", (prefix) => {
    expect(missingLifecycleRules([{ ...expire, prefix }, markers])).toEqual([]);
  });

  it("does not count a prefix that is not a prefix of calls/", () => {
    expect(missingLifecycleRules([{ ...expire, prefix: "calls/x" }, markers])).toEqual(["expire-calls"]);
  });

  it("counts the guide's actions split across rules differently, as the same", () => {
    const current: LifecycleRule = { enabled: true, prefix: "calls/", expirationDays: 1 };
    const rest: LifecycleRule = { enabled: true, prefix: "", noncurrentDays: 1, expiredObjectDeleteMarker: true };
    expect(missingLifecycleRules([current, rest])).toEqual([]);
  });

  it("does not count noncurrent expiry that keeps newer versions back", () => {
    expect(missingLifecycleRules([{ ...expire, newerNoncurrentVersions: 100 }, markers])).toEqual(["expire-calls"]);
  });
});

describe("bucketReportLines", () => {
  const r2VersioningLine = "Phone link bucket versioning: this storage does not keep object versions, so phone pages are not pinned; keep the bucket to a single writer (docs/phone-link.md)";
  const r2LifecycleRefusalLine = "Phone link bucket lifecycle rules: the storage token cannot read bucket settings. This is expected for an object-only token scoped to this bucket. If phone links also fail, check that the token is scoped to the configured bucket. Run npx wrangler r2 bucket lifecycle list <bucket> with bucket administration access to see the rules.";
  const options = { bucket: "fake-bucket", region: "auto" };
  const applied: BucketSettings["lifecycle"] = { ok: true, value: guideRules().map(asRule) };
  const currentOnly: BucketSettings["lifecycle"] = {
    ok: true, value: [{ enabled: true, prefix: "calls/", expirationDays: 1 }],
  };

  it("reports an enabled, fully configured bucket in two plain lines", () => {
    expect(bucketReportLines({ versioning: { ok: true, value: "Enabled" }, lifecycle: applied })).toEqual([
      "Phone link bucket versioning: enabled",
      "Phone link bucket lifecycle rules: applied",
    ]);
  });

  it("names the one-time fix for a bucket that never kept versions", () => {
    const [line] = bucketReportLines({ versioning: { ok: true, value: "Unversioned" }, lifecycle: applied });
    expect(line).toContain("never enabled");
    expect(line).toContain("not pinned");
  });

  it.each(["https://account.r2.cloudflarestorage.com", "https://account.eu.r2.cloudflarestorage.com"])(
    "skips versioning on R2 at %s but reads it on a non-R2 host",
    async (endpoint) => {
      const r2 = bucketClient(endpoint);
      const other = bucketClient("https://gateway.example");
      const [r2Settings, otherSettings] = await Promise.all([
        readBucketSettings(options, r2),
        readBucketSettings(options, other),
      ]);
      expect(other.queries.toSorted()).toEqual(["lifecycle", "versioning"]);
      expect(otherSettings.versioning.ok).toBe(false);
      expect(r2.queries).toEqual(["lifecycle"]);
      expect(bucketReportLines(r2Settings)).toEqual([
        r2VersioningLine,
        "Phone link bucket lifecycle rules: applied",
      ]);
    },
  );

  it.each([
    "https://account.r2.cloudflarestorage.com.example",
    "https://account.not-r2.cloudflarestorage.com",
  ])("leaves version cleanup unverified when the non-R2 host %s returns NotImplemented", async (endpoint) => {
    const settings = await readBucketSettings(options, bucketClient(endpoint));
    expect(bucketReportLines(settings)).toEqual([
      "Phone link bucket versioning: could not be read (the bucket setting could not be read)",
      "Phone link bucket lifecycle rules: current-object expiry applied; version cleanup could not be checked",
    ]);
  });

  it.each(["AccessDenied", "Forbidden", undefined])("explains that an R2 lifecycle refusal (%s) can also mean the token is scoped to the wrong bucket", async (code) => {
    const failure = { status: 403, ...(code === undefined ? {} : { code }) };
    const settings = await readBucketSettings(options, bucketClient("https://account.r2.cloudflarestorage.com", failure));
    expect(bucketReportLines(settings)).toEqual([r2VersioningLine, r2LifecycleRefusalLine]);
  });

  it.each(["eu", "fedramp", "us"])("includes the resolved R2 jurisdiction %s in the Wrangler command", async (jurisdiction) => {
    const settings = await readBucketSettings(
      options,
      bucketClient(`https://account.${jurisdiction}.r2.cloudflarestorage.com`, { status: 403, code: "AccessDenied" }),
    );
    expect(bucketReportLines(settings)[1]).toContain(
      `npx wrangler r2 bucket lifecycle list <bucket> --jurisdiction ${jurisdiction} with bucket administration access`,
    );
  });

  it.each([
    ["https://gateway.example", { status: 403, code: "AccessDenied" }, "AccessDenied; storage refused s3:GetLifecycleConfiguration on the bucket"],
    ["https://account.r2.cloudflarestorage.com", { status: 403, code: "SignatureDoesNotMatch" }, "storage rejected the request signature. Check the secret key"],
    ["https://account.r2.cloudflarestorage.com", { status: 403, code: "ExpiredRequest" }, "the bucket setting could not be read"],
    ["https://account.r2.cloudflarestorage.com", { status: 500, code: "InternalError" }, "the bucket setting could not be read"],
  ] as const)("preserves the lifecycle failure wording for %s returning %j", async (endpoint, failure, reason) => {
    const settings = await readBucketSettings(options, bucketClient(endpoint, failure));
    expect(bucketReportLines(settings)[1]).toBe(`Phone link bucket lifecycle rules: could not be read (${reason})`);
  });

  it("accepts a current-object expiry rule on a bucket that was never versioned", () => {
    expect(bucketReportLines({ versioning: { ok: true, value: "Unversioned" }, lifecycle: currentOnly })[1]).toBe(
      "Phone link bucket lifecycle rules: applied",
    );
  });

  it.each(["Enabled", "Suspended"] as const)("requires version cleanup when versioning is %s", (value) => {
    expect(bucketReportLines({ versioning: { ok: true, value }, lifecycle: currentOnly })[1]).toContain(
      "missing expire-calls, remove-expired-delete-markers",
    );
  });

  it("does not claim the lifecycle rules are applied when versioning could not be read", () => {
    expect(bucketReportLines({ versioning: { ok: false, reason: "the bucket setting could not be read" }, lifecycle: currentOnly })[1]).toBe(
      "Phone link bucket lifecycle rules: current-object expiry applied; version cleanup could not be checked",
    );
  });

  it("leaves version cleanup unverified even if the store has no current-object expiry rule", () => {
    const lines = bucketReportLines({
      versioning: { ok: false, reason: "the bucket setting could not be read" },
      lifecycle: { ok: true, value: [] },
    });
    expect(lines[1]).toContain("version cleanup could not be checked");
    expect(lines[1]).toContain("configure call objects under calls/ to expire after one day");
  });

  it("words a failed read by its reason, as given", () => {
    const lines = bucketReportLines({
      versioning: { ok: false, reason: "NoSuchBucket; the bucket does not exist" },
      lifecycle: { ok: false, reason: "could not reach the storage service" },
    });
    expect(lines).toEqual([
      "Phone link bucket versioning: could not be read (NoSuchBucket; the bucket does not exist)",
      "Phone link bucket lifecycle rules: could not be read (could not reach the storage service)",
    ]);
  });
});

describe("describeReadFailure", () => {
  const err = (name: string, code?: string): Error => Object.assign(new Error("message text not for output"), { name, ...(code === undefined ? {} : { code }) });

  it("never exposes unrecognized upstream names or messages", () => {
    const detail = "fake-bucket arn:aws:s3:::fake-bucket https://fake.example request-id-123";
    const result = describeReadFailure({ name: detail, code: detail, message: detail }, "s3:GetBucketVersioning");
    expect(result).toBe("the bucket setting could not be read");
    for (const value of ["fake-bucket", "arn:aws", "fake.example", "request-id-123"]) expect(result).not.toContain(value);
  });

  it("names the permission only when S3 refused", () => {
    expect(describeReadFailure(err("AccessDenied"), "s3:GetLifecycleConfiguration")).toBe(
      "AccessDenied; storage refused s3:GetLifecycleConfiguration on the bucket",
    );
  });

  it.each([
    [err("NoSuchBucket"), "NoSuchBucket; the bucket does not exist"],
    [err("CredentialsProviderError"), "storage credentials are missing, invalid or expired"],
    [err("TimeoutError"), "could not reach the storage service"],
    [err("Error", "ECONNREFUSED"), "could not reach the storage service"],
    [err("SomethingNew"), "the bucket setting could not be read"],
  ])("words %s without the policy or the message", (error, words) => {
    const said = describeReadFailure(error, "s3:GetBucketVersioning");
    expect(said).toBe(words);
    expect(said).not.toContain("message text");
  });
});
