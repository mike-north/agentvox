/**
 * Tests for the mailbox store boundary: environment configuration and the in-memory fake that
 * other mailbox tests rely on. The real SDK-backed store is a thin wrapper and is not unit tested.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/ShareObjectPreSignedURL.html
 */
import { describe, expect, it } from "vitest";
import { ObjectTooLargeError, createS3Store, storeFromEnv } from "../../src/mailbox/s3-store.js";
import { fakeStore } from "./fake-store.js";

describe("storeFromEnv", () => {
  it("returns options when bucket and region are both set", () => {
    expect(storeFromEnv({ VOX_MAILBOX_BUCKET: "b", AWS_REGION: "us-west-2" })).toEqual({
      bucket: "b",
      region: "us-west-2",
    });
  });

  it("returns null when the bucket is missing or empty", () => {
    expect(storeFromEnv({ AWS_REGION: "us-west-2" })).toBeNull();
    expect(storeFromEnv({ VOX_MAILBOX_BUCKET: "", AWS_REGION: "us-west-2" })).toBeNull();
  });

  it("returns null when the region is missing or empty", () => {
    expect(storeFromEnv({ VOX_MAILBOX_BUCKET: "b" })).toBeNull();
    expect(storeFromEnv({ VOX_MAILBOX_BUCKET: "b", AWS_REGION: "" })).toBeNull();
  });
});

describe("fakeStore", () => {
  it("round-trips an object and returns null for a missing key", async () => {
    const { store, objects } = fakeStore();
    await store.putObject("a/offer", Uint8Array.of(1, 2, 3), "application/octet-stream");
    expect(await store.getObject("a/offer", 3)).toEqual(Uint8Array.of(1, 2, 3));
    expect(objects.has("a/offer")).toBe(true);
    expect(await store.getObject("a/answer", 3)).toBeNull();
  });

  it("refuses an object larger than the reader's cap", async () => {
    const { store } = fakeStore();
    await store.putObject("a/offer", Uint8Array.of(1, 2, 3, 4), "application/octet-stream");
    await expect(store.getObject("a/offer", 3)).rejects.toBeInstanceOf(ObjectTooLargeError);
  });

  it("presigns deterministic URLs and records them", async () => {
    const { store, presigned } = fakeStore();
    expect(await store.presign("PUT", "a/offer", 60000)).toBe("https://fake.s3/a/offer?m=PUT&ttl=60000");
    expect(presigned).toEqual(["https://fake.s3/a/offer?m=PUT&ttl=60000"]);
  });

  it("reports no credential expiry unless given one", async () => {
    expect(await fakeStore().store.credentialExpiry()).toBeNull();
    const at = new Date("2024-01-15T10:30:00.000Z");
    expect(await fakeStore({ credentialExpiry: at }).store.credentialExpiry()).toEqual(at);
  });
});

/**
 * The real store's presign: a GET given a version id carries it as the `versionId` query
 * parameter, which is how S3 names an object version; without one it does not. Presigning is
 * offline, so no bucket is contacted.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html (versionId)
 */
describe("createS3Store presign", () => {
  const credentials = { AWS_ACCESS_KEY_ID: "not-real", AWS_SECRET_ACCESS_KEY: "not-real" };
  const make = () => {
    for (const [k, v] of Object.entries(credentials)) process.env[k] = v;
    return createS3Store({ bucket: "b", region: "us-east-1" }, {});
  };

  it("names the version in a pinned GET and signs it", async () => {
    const url = new URL(await make().presign("GET", "calls/x/index.html", 60_000, undefined, "ver-1"));
    expect(url.searchParams.get("versionId")).toBe("ver-1");
    expect(url.searchParams.get("X-Amz-Signature")).not.toBeNull();
  });

  it("leaves the version out of an ordinary GET", async () => {
    const url = new URL(await make().presign("GET", "calls/x/index.html", 60_000));
    expect(url.searchParams.has("versionId")).toBe(false);
  });
});
