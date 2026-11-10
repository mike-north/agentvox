/**
 * Tests for the mailbox store boundary: environment configuration and the in-memory fake that
 * other mailbox tests rely on. The real SDK-backed store is a thin wrapper and is not unit tested.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/ShareObjectPreSignedURL.html
 */
import type { S3Client } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
 * The real store's presign and upload, through the SDK. Presigning is offline, so no bucket is
 * contacted; the upload goes through an injected client that answers with a canned response, the
 * way S3 would. A GET given a version id carries it as the `versionId` query parameter, which is
 * how S3 names an object version.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html (versionId)
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html (x-amz-version-id)
 */
describe("createS3Store", () => {
  const savedKeys = { id: process.env["AWS_ACCESS_KEY_ID"], secret: process.env["AWS_SECRET_ACCESS_KEY"] };
  beforeAll(() => {
    process.env["AWS_ACCESS_KEY_ID"] = "not-real";
    process.env["AWS_SECRET_ACCESS_KEY"] = "not-real";
  });
  afterAll(() => {
    for (const [name, value] of [
      ["AWS_ACCESS_KEY_ID", savedKeys.id],
      ["AWS_SECRET_ACCESS_KEY", savedKeys.secret],
    ] as const) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  });
  const make = () => createS3Store({ bucket: "b", region: "us-east-1" });

  it("names the version in a pinned GET and signs it", async () => {
    const url = new URL(await make().presign("GET", "calls/x/index.html", 60_000, undefined, "ver-1"));
    expect(url.searchParams.get("versionId")).toBe("ver-1");
    expect(url.searchParams.get("X-Amz-Signature")).not.toBeNull();
  });

  it("signs a different address for a different version, so a swapped versionId does not verify", async () => {
    const store = make();
    const first = new URL(await store.presign("GET", "calls/x/index.html", 60_000, undefined, "ver-1"));
    const second = new URL(await store.presign("GET", "calls/x/index.html", 60_000, undefined, "ver-2"));
    expect(first.searchParams.get("X-Amz-Signature")).not.toBe(second.searchParams.get("X-Amz-Signature"));
  });

  it("leaves the version out of an ordinary GET", async () => {
    const url = new URL(await make().presign("GET", "calls/x/index.html", 60_000));
    expect(url.searchParams.has("versionId")).toBe(false);
  });

  /** A client whose `send` answers every command with `response`. */
  const answering = (response: object): S3Client => ({ send: () => Promise.resolve(response) }) as unknown as S3Client;
  const upload = (response: object) =>
    createS3Store({ bucket: "b", region: "us-east-1" }, answering(response)).putObject(
      "calls/x/index.html",
      Uint8Array.of(1),
      "text/html",
    );

  it("returns the version id S3 assigned to the upload", async () => {
    expect(await upload({ VersionId: "ver-1" })).toBe("ver-1");
  });

  // Regression: S3 reports a suspended bucket's upload as the literal version "null". Taking it
  // for a version id would mint a link naming `versionId=null` and label it pinned.
  it.each([{ VersionId: "null" }, { VersionId: "" }, {}])("returns no version for %j (the bucket keeps none)", async (response) => {
    expect(await upload(response)).toBeNull();
  });
});
