/**
 * How the real SDK's parse of S3's lifecycle filter forms becomes the doctor's judgment of which
 * keys a rule covers. S3 can put a rule's prefix in `Filter/Prefix`, in `Filter/And/Prefix`, in a
 * legacy top-level `Prefix`, or leave it empty for the whole bucket, and a tag or size filter
 * narrows a rule so it does not cover every key under `calls/`. The XML is written by hand from
 * the API reference and served by a stand-in endpoint, so the SDK's own parser runs.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetBucketLifecycleConfiguration.html
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_LifecycleRuleFilter.html
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_LifecycleRule.html (legacy Prefix)
 */
import { readFileSync } from "node:fs";
import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { missingLifecycleRules } from "../../src/mailbox/bucket-report.js";
import { bucketLifecycleRules } from "../../src/mailbox/s3-store.js";
import { lifecycleRulesXml, startFakeS3, type FakeS3 } from "../cli/fake-s3.js";

let s3: FakeS3;
beforeEach(async () => {
  s3 = await startFakeS3();
});
afterEach(async () => {
  await s3.close();
});

/** One rule that expires current objects in a day, with `placement` where its filter or prefix goes. */
const rule = (placement: string): string =>
  `<Rule><ID>r</ID>${placement}<Status>Enabled</Status><Expiration><Days>1</Days></Expiration></Rule>`;

/** The one rule S3 returns for `rulesXml`, as the doctor reads it. */
async function read(rulesXml: string) {
  s3.answers = { ...s3.answers, lifecycle: lifecycleRulesXml(rulesXml) };
  const client = new S3Client({
    region: "us-east-1",
    endpoint: s3.endpoint,
    forcePathStyle: true,
    requestHandler: { httpsAgent: { ca: readFileSync(s3.certificatePath) } },
    credentials: { accessKeyId: "not-real", secretAccessKey: "not-real" },
  });
  try {
    return (await bucketLifecycleRules({ bucket: "b", region: "us-east-1" }, { client })) ?? [];
  } finally {
    client.destroy();
  }
}

describe("the prefix a lifecycle rule covers, from each filter form S3 returns", () => {
  it.each([
    ["Filter/Prefix", rule("<Filter><Prefix>calls/</Prefix></Filter>"), "calls/"],
    ["Filter/And with a prefix only", rule("<Filter><And><Prefix>calls/</Prefix></And></Filter>"), "calls/"],
    ["a legacy top-level Prefix of calls/", rule("<Prefix>calls/</Prefix>"), "calls/"],
    ["a legacy top-level Prefix of other/", rule("<Prefix>other/</Prefix>"), "other/"],
    ["an empty Filter (the whole bucket)", rule("<Filter/>"), ""],
    ["an empty Prefix (the whole bucket)", rule("<Filter><Prefix></Prefix></Filter>"), ""],
  ])("reads %s", async (_form, xml, prefix) => {
    const [parsed] = await read(xml);
    expect(parsed).toMatchObject({ enabled: true, prefix, expirationDays: 1 });
  });

  it.each([
    ["Filter/And with a tag", rule("<Filter><And><Prefix>calls/</Prefix><Tag><Key>k</Key><Value>v</Value></Tag></And></Filter>")],
    ["a top-level Filter/Tag", rule("<Filter><Tag><Key>k</Key><Value>v</Value></Tag></Filter>")],
    ["a size filter", rule("<Filter><ObjectSizeGreaterThan>1024</ObjectSizeGreaterThan></Filter>")],
    [
      "Filter/And with a size bound",
      rule("<Filter><And><Prefix>calls/</Prefix><ObjectSizeLessThan>1024</ObjectSizeLessThan></And></Filter>"),
    ],
  ])("treats %s as not covering every key under calls/", async (_form, xml) => {
    const [parsed] = await read(xml);
    expect(parsed?.prefix).toBeNull();
  });

  // Judged end to end: a narrowed rule is not the guide's rule, a whole-bucket or legacy one is.
  it("judges a tag-filtered expiry as missing, and a legacy calls/ or whole-bucket one as applied", async () => {
    const markers =
      '<Rule><ID>m</ID><Filter><Prefix>calls/</Prefix></Filter><Status>Enabled</Status><Expiration><ExpiredObjectDeleteMarker>true</ExpiredObjectDeleteMarker></Expiration></Rule>';
    const noncurrent = (placement: string): string =>
      `<Rule><ID>r</ID>${placement}<Status>Enabled</Status><Expiration><Days>1</Days></Expiration><NoncurrentVersionExpiration><NoncurrentDays>1</NoncurrentDays></NoncurrentVersionExpiration></Rule>`;
    const tagged = "<Filter><And><Prefix>calls/</Prefix><Tag><Key>k</Key><Value>v</Value></Tag></And></Filter>";

    expect(missingLifecycleRules(await read(noncurrent(tagged) + markers))).toEqual(["expire-calls"]);
    expect(missingLifecycleRules(await read(noncurrent("<Prefix>calls/</Prefix>") + markers))).toEqual([]);
    expect(missingLifecycleRules(await read(noncurrent("<Prefix>other/</Prefix>") + markers))).toEqual(["expire-calls"]);
    expect(missingLifecycleRules(await read(noncurrent("<Filter/>") + markers))).toEqual([]);
  });
});
