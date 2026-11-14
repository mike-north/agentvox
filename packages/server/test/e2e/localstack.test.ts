/**
 * The call loop's phone-link rails, checked without LocalStack: the endpoint is never AWS, a
 * minted link reads apart into the page object and version it names, its key is found to be
 * searched for and never kept elsewhere, and the bridge the loop composes mints through the
 * mailbox store it was handed rather than one of its own.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/bucketnamingrules.html
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/VirtualHosting.html#path-style-access
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { startBridge } from "../../e2e/harness/bridge.js";
import { makeBridgeHome, removeBridgeHome } from "../../e2e/harness/bridge-home.js";
import { LOCALSTACK_ENDPOINT_ENV, STALE_BUCKET_MS, localstackEndpoint, phoneLinkKey, readPhoneLink, runBucketName, staleRunBuckets, type MailboxStore } from "../../e2e/harness/localstack.js";
import { freePort } from "../../e2e/harness/system.js";
import { VoiceStandIn } from "../../e2e/harness/voice-stand-in.js";
import { mintLink } from "../../src/link-command.js";
import { mintPhoneLink } from "../../e2e/harness/phone-link.js";

const CHECKOUT = resolve(import.meta.dirname, "../../../..");
const BUCKET = "agentvox-e2e-0123456789ab";
/** 43 base64url characters: a 32-byte key, as the link format carries it. */
const KEY = "q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA";

describe("the LocalStack endpoint", () => {
  it("is absent when the variable is unset or blank, so phone-link scenarios are skipped", () => {
    expect(localstackEndpoint({})).toBeNull();
    expect(localstackEndpoint({ [LOCALSTACK_ENDPOINT_ENV]: "  " })).toBeNull();
  });

  it("is the URL the variable names", () => {
    expect(localstackEndpoint({ [LOCALSTACK_ENDPOINT_ENV]: "https://localstack.example.lan" })?.host).toBe("localstack.example.lan");
  });

  it("is never AWS itself, whatever the region, partition or service host", () => {
    for (const url of [
      "https://s3.amazonaws.com",
      "https://s3.us-west-2.amazonaws.com",
      "https://my-bucket.s3.amazonaws.com",
      "https://S3.AMAZONAWS.COM",
      // AWS's China partition has its own domain.
      "https://s3.cn-north-1.amazonaws.com.cn",
      "https://s3.cn-northwest-1.AMAZONAWS.COM.CN",
    ]) {
      expect(() => localstackEndpoint({ [LOCALSTACK_ENDPOINT_ENV]: url })).toThrow(/LocalStack only/);
    }
  });
});

describe("a minted phone link, read apart", () => {
  const page = `https://localstack.example.lan/${BUCKET}/calls/abc123/index.html`;

  it("names the page object in the run's bucket, path style, and the version it pins", () => {
    const link = readPhoneLink(`${page}?versionId=v-42&X-Amz-Signature=sig#m=1.abc123.${KEY}`, BUCKET);
    expect(link.key).toBe("calls/abc123/index.html");
    expect(link.versionId).toBe("v-42");
    expect(link.pageUrl.hash).toBe("");
    expect(link.pageUrl.searchParams.get("X-Amz-Signature")).toBe("sig");
  });

  it("names no version when the link is unpinned", () => {
    expect(readPhoneLink(`${page}?X-Amz-Signature=sig#m=1.abc123.${KEY}`, BUCKET).versionId).toBeNull();
  });

  it("refuses a link whose page is in another bucket", () => {
    expect(() => readPhoneLink(`https://localstack.example.lan/someone-elses/calls/abc123/index.html#m=1.abc123.${KEY}`, BUCKET)).toThrow(/not in the run's bucket/);
  });

  it("yields the fragment's key, the part after the version and the mailbox id", () => {
    expect(phoneLinkKey(`${page}?versionId=v-42#m=1.abc123.${KEY}`)).toBe(KEY);
  });

  it("yields no key from a link without the fragment, or with a fragment missing its key", () => {
    expect(phoneLinkKey(page)).toBeNull();
    expect(phoneLinkKey(`${page}#m=1.abc123`)).toBeNull();
  });
});

describe("the run's bucket name", () => {
  it("is a valid S3 bucket name, marked as the loop's, and new each run", () => {
    const a = runBucketName();
    const b = runBucketName();
    expect(a).toMatch(/^agentvox-e2e-[0-9a-f]{12}$/);
    expect(a.length).toBeLessThanOrEqual(63);
    expect(a).not.toBe(b);
  });
});

describe("the sweep of earlier runs' buckets", () => {
  const NOW = new Date("2026-11-10T12:00:00.000Z");
  const ago = (ms: number): Date => new Date(NOW.getTime() - ms);

  it("takes the loop's own buckets older than an hour", () => {
    expect(staleRunBuckets([{ name: "agentvox-e2e-0123456789ab", created: ago(STALE_BUCKET_MS + 1000) }], NOW)).toEqual(["agentvox-e2e-0123456789ab"]);
  });

  it("leaves a run bucket an hour old or younger, which may belong to a run still going", () => {
    expect(staleRunBuckets([{ name: "agentvox-e2e-0123456789ab", created: ago(STALE_BUCKET_MS) }, { name: "agentvox-e2e-ba9876543210", created: ago(60_000) }], NOW)).toEqual([]);
  });

  it("leaves every bucket not named as the loop names its own, however old", () => {
    const old = ago(30 * 24 * 60 * 60_000);
    expect(
      staleRunBuckets(
        [
          { name: "agentvox-mailbox", created: old },
          { name: "agentvox-e2e-0123456789AB", created: old },
          { name: "agentvox-e2e-0123456789ab-extra", created: old },
          { name: "x-agentvox-e2e-0123456789ab", created: old },
          { name: "agentvox-e2e-0123", created: old },
        ],
        NOW,
      ),
    ).toEqual([]);
  });

  it("leaves a run bucket whose age it cannot tell", () => {
    expect(staleRunBuckets([{ name: "agentvox-e2e-0123456789ab", created: undefined }], NOW)).toEqual([]);
  });
});

describe("the loop's bridge with a mailbox", () => {
  it("mints a phone link through the store it was handed, not one of its own", async () => {
    const puts: { key: string; contentType: string }[] = [];
    const store: MailboxStore = {
      putObject: (key, _body, contentType) => {
        puts.push({ key, contentType });
        return Promise.resolve(`version-of-${key}`);
      },
      getObject: () => Promise.resolve(null),
      presign: (method, key, _ttl, _type, versionId) =>
        Promise.resolve(`https://store.example.lan/${BUCKET}/${key}?method=${method}${versionId === undefined ? "" : `&versionId=${versionId}`}`),
      credentialExpiry: () => Promise.resolve(null),
    };
    const standIn = new VoiceStandIn();
    const port = await freePort();
    const home = makeBridgeHome();
    const bridge = await startBridge({
      checkout: CHECKOUT,
      port,
      eventsDir: mkdtempSync(join(tmpdir(), "agentvox-e2e-mailbox-")),
      home,
      liveSessionDeps: standIn.deps,
      mailbox: { config: { bucket: BUCKET, region: "us-east-1" }, store },
    });
    try {
      const outcome = await mintPhoneLink(mintLink, port, home);
      expect(outcome.code).toBe(0);
      const link = outcome.stdout.split("\n")[0] ?? "";
      const read = readPhoneLink(link, BUCKET);
      const page = puts.find((p) => p.key === read.key);
      expect(page?.contentType).toMatch(/^text\/html/);
      // Whether the link pins that version is the checkout's mailbox's to decide; the scenario checks it.
      expect(new URL(link).host).toBe("store.example.lan");
      expect(phoneLinkKey(link)).not.toBeNull();
    } finally {
      await bridge.close();
      await standIn.close();
      removeBridgeHome(home);
    }
  });
});
