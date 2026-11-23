/**
 * Tests for the report lines about the phone link's bucket, and for the judgment of which
 * documented lifecycle rules a bucket lacks. The documented rules are read from the setup guide's
 * own `lifecycle.json`, so the guide and the check cannot drift apart: the guide's rules must be
 * judged applied, and dropping either must be noticed.
 *
 * @see ../../../../docs/phone-link.md ("Bucket setup")
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/intro-lifecycle-rules.html
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  bucketReportLines,
  describeReadFailure,
  missingLifecycleRules,
  type BucketSettings,
  type LifecycleRule,
} from "../../src/mailbox/bucket-report.js";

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
  const applied: BucketSettings["lifecycle"] = { ok: true, value: guideRules().map(asRule) };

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

  it("words a failed read by its reason, as given", () => {
    const lines = bucketReportLines({
      versioning: { ok: false, reason: "NoSuchBucket; the bucket does not exist" },
      lifecycle: { ok: false, reason: "could not reach S3" },
    });
    expect(lines).toEqual([
      "Phone link bucket versioning: could not be read (NoSuchBucket; the bucket does not exist)",
      "Phone link bucket lifecycle rules: could not be read (could not reach S3)",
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
      "AccessDenied; the bridge's policy needs s3:GetLifecycleConfiguration on the bucket",
    );
  });

  it.each([
    [err("NoSuchBucket"), "NoSuchBucket; the bucket does not exist"],
    [err("CredentialsProviderError"), "no AWS credentials in this environment"],
    [err("TimeoutError"), "could not reach S3"],
    [err("Error", "ECONNREFUSED"), "could not reach S3"],
    [err("SomethingNew"), "the bucket setting could not be read"],
  ])("words %s without the policy or the message", (error, words) => {
    const said = describeReadFailure(error, "s3:GetBucketVersioning");
    expect(said).toBe(words);
    expect(said).not.toContain("message text");
  });
});
