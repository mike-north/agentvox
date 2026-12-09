/**
 * Tests for mailbox configuration, offline signing, bounded object reads against loopback and
 * the setup guide's account of what an invitation carries.
 *
 * @see https://developers.cloudflare.com/r2/api/s3/api/
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/ShareObjectPreSignedURL.html
 * @see https://docs.aws.amazon.com/sdkref/latest/guide/feature-ss-endpoints.html
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html (Range)
 */
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { describeMailboxFailure } from "../../src/mailbox/link-failure.js";
import { ObjectTooLargeError, createS3Store, storeFromEnv } from "../../src/mailbox/s3-store.js";
import { startFakeS3 } from "../cli/fake-s3.js";
import { fakeStore } from "./fake-store.js";

describe("storeFromEnv", () => {
  const configured = { VOX_MAILBOX_BUCKET: "phone-bucket", AWS_REGION: "auto" };

  it.each(["https://fake-account.r2.cloudflarestorage.com", "https://fake-account.r2.cloudflarestorage.com/"])(
    "accepts the HTTPS origin %s and preserves the preferred credential profile",
    (endpoint) => {
      expect(storeFromEnv({ ...configured, VOX_MAILBOX_ENDPOINT: endpoint, VOX_MAILBOX_PROFILE: "fake-phone-profile" })).toEqual({
        bucket: "phone-bucket",
        region: "auto",
        endpoint: "https://fake-account.r2.cloudflarestorage.com",
        profile: "fake-phone-profile",
      });
    },
  );

  it("treats empty endpoint and profile values as unset", () => {
    expect(storeFromEnv({ ...configured, VOX_MAILBOX_ENDPOINT: "", VOX_MAILBOX_PROFILE: "" })).toEqual({
      bucket: "phone-bucket", region: "auto",
    });
  });

  it.each([
    "http://fake-storage.example",
    "https://fake-storage.example/fake-secret",
    "https://fake-storage.example/fake-secret/..",
    "https://fake-storage.example/?token=fake-secret",
    "https://fake-storage.example?",
    "https://fake-storage.example/#fake-secret",
    "https://fake-storage.example#",
    "https://fake-user:fake-secret@fake-storage.example",
    "https://@fake-storage.example",
    "not a URL",
  ])("rejects %s with a fixed diagnostic", (endpoint) => {
    expect(() => storeFromEnv({ ...configured, VOX_MAILBOX_ENDPOINT: endpoint })).toThrow(
      "VOX_MAILBOX_ENDPOINT must be an HTTPS origin with no path, query, fragment or user information.",
    );
  });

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

describe("the SDK's mailbox endpoint and profile", () => {
  /** Isolates profile resolution from the developer's AWS configuration. */
  function sharedProfiles(config: string): void {
    const dir = mkdtempSync(join(tmpdir(), "vox-storage-profile-"));
    const configPath = join(dir, "config");
    const credentialsPath = join(dir, "credentials");
    writeFileSync(configPath, config);
    writeFileSync(credentialsPath, [
      "[ambient]", "aws_access_key_id=fake-ambient-id", "aws_secret_access_key=fake-ambient-secret",
      "aws_session_token=fake-source-token",
      "[mailbox]", "aws_access_key_id=fake-mailbox-id", "aws_secret_access_key=fake-mailbox-secret",
    ].join("\n"), { mode: 0o600 });
    vi.stubEnv("AWS_CONFIG_FILE", configPath);
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", credentialsPath);
    vi.stubEnv("AWS_PROFILE", "ambient");
    vi.stubEnv("AWS_ENDPOINT_URL", undefined);
    vi.stubEnv("AWS_ENDPOINT_URL_S3", undefined);
    vi.stubEnv("AWS_ENDPOINT_URL_STS", undefined);
    vi.stubEnv("AWS_IGNORE_CONFIGURED_ENDPOINT_URLS", undefined);
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("presigns page, offer and answer on the same virtual host, using the mailbox profile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vox-storage-profile-"));
    const credentials = join(dir, "credentials");
    const config = join(dir, "config");
    writeFileSync(credentials, [
      "[default]", "aws_access_key_id=fake-default-id", "aws_secret_access_key=fake-default-secret",
      "[fake-mailbox]", "aws_access_key_id=fake-mailbox-id", "aws_secret_access_key=fake-mailbox-secret",
    ].join("\n"), { mode: 0o600 });
    writeFileSync(config, "[profile fake-mailbox]\nendpoint_url = https://wrong-profile.example\n");
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", credentials);
    vi.stubEnv("AWS_CONFIG_FILE", config);
    vi.stubEnv("AWS_PROFILE", "default");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "fake-shell-id");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fake-shell-secret");
    vi.stubEnv("AWS_ENDPOINT_URL", "https://wrong-global.example");
    vi.stubEnv("AWS_ENDPOINT_URL_S3", "http://wrong-service.example");
    const sdkWarning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const opts = storeFromEnv({
      VOX_MAILBOX_BUCKET: "phone-bucket",
      AWS_REGION: "auto",
      VOX_MAILBOX_ENDPOINT: "https://fake-account.r2.cloudflarestorage.com",
      VOX_MAILBOX_PROFILE: "fake-mailbox",
    });
    if (opts === null) throw new Error("the mailbox is configured");
    const store = createS3Store(opts);
    const urls = await Promise.all([
      store.presign("GET", "calls/x/index.html", 60_000),
      store.presign("PUT", "calls/x/offer", 60_000, "application/octet-stream"),
      store.presign("GET", "calls/x/answer", 60_000),
    ]);
    for (const address of urls) {
      const url = new URL(address);
      expect(url.origin).toBe("https://phone-bucket.fake-account.r2.cloudflarestorage.com");
      expect(url.searchParams.get("X-Amz-Credential")).toMatch(/^fake-mailbox-id\/\d{8}\/auto\/s3\/aws4_request$/);
      expect(url.searchParams.has("versionId")).toBe(false);
      expect([...url.searchParams.keys()].some((key) => key.startsWith("x-amz-checksum-"))).toBe(false);
    }
    expect(sdkWarning).not.toHaveBeenCalled();
    expect(process.env["AWS_PROFILE"]).toBe("default");
  });

  it.each([
    ["endpoint_url", "endpoint_url = https://ambient.example\n"],
    ["services", "services = ambient-services\n\n[services ambient-services]\ns3 =\n  endpoint_url = https://ambient.example\n"],
  ])("never uses the ambient profile's %s with a named mailbox profile", async (_form, config) => {
    sharedProfiles(`[profile ambient]\n${config}`);
    const store = createS3Store({ bucket: "phone-bucket", region: "us-west-2", profile: "mailbox" });
    const url = new URL(await store.presign("GET", "calls/x/index.html", 60_000));
    expect(url.origin).toBe("https://phone-bucket.s3.us-west-2.amazonaws.com");
    expect(url.searchParams.get("X-Amz-Credential")).toMatch(/^fake-mailbox-id\//);
  });

  it.each([
    { source: "AWS_ENDPOINT_URL", env: "AWS_ENDPOINT_URL", profileSettings: "" },
    { source: "AWS_ENDPOINT_URL_STS", env: "AWS_ENDPOINT_URL_STS", profileSettings: "" },
    { source: "profile endpoint_url", env: undefined, profileSettings: "endpoint_url = https://wrong-profile.example\n" },
    {
      source: "profile services",
      env: undefined,
      profileSettings: "services = wrong-services\n\n[services wrong-services]\nsts =\n  endpoint_url = https://wrong-profile.example\n",
    },
  ])("keeps a role profile's STS request on HTTPS AWS despite $source", async ({ env, profileSettings }) => {
    sharedProfiles([
      "[profile role]", "role_arn = arn:aws:iam::123456789012:role/fake-mailbox",
      "source_profile = ambient", "region = us-west-2", "role_session_name = fake-mailbox-session",
      profileSettings,
    ].join("\n"));
    if (env !== undefined) vi.stubEnv(env, "http://wrong-endpoint.example");
    vi.stubEnv("AWS_MAX_ATTEMPTS", "1");
    if (env === undefined) vi.stubEnv("AWS_PROFILE", "role");
    // Stop at the transport boundary even if the SDK resolves an unexpected destination.
    const stopped = new Error("intercepted before transmission");
    const send = vi.spyOn(NodeHttpHandler.prototype, "handle").mockRejectedValue(stopped);
    const store = createS3Store({
      bucket: "phone-bucket", region: "auto", profile: "role", endpoint: "https://storage.example",
    });
    await expect(store.credentialExpiry()).rejects.toBe(stopped);
    expect(send).toHaveBeenCalledTimes(1);
    const request = send.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      protocol: "https:", hostname: "sts.us-west-2.amazonaws.com", method: "POST",
      headers: { "x-amz-security-token": "fake-source-token" },
    });
    expect(request?.body).toContain("Action=AssumeRole&");
  });

  it("isolates STS for a named web identity profile as well as a source profile", async () => {
    const token = join(mkdtempSync(join(tmpdir(), "vox-web-identity-")), "token");
    writeFileSync(token, "fake-web-identity-token", { mode: 0o600 });
    sharedProfiles([
      "[profile web-identity]", "role_arn = arn:aws:iam::123456789012:role/fake-mailbox",
      `web_identity_token_file = ${token}`, "role_session_name = fake-mailbox-session",
    ].join("\n"));
    vi.stubEnv("AWS_ENDPOINT_URL_STS", "http://wrong-endpoint.example");
    vi.stubEnv("AWS_MAX_ATTEMPTS", "1");
    const stopped = new Error("intercepted before transmission");
    const send = vi.spyOn(NodeHttpHandler.prototype, "handle").mockRejectedValue(stopped);
    const store = createS3Store({ bucket: "phone-bucket", region: "us-west-2", profile: "web-identity" });
    await expect(store.credentialExpiry()).rejects.toBe(stopped);
    expect(send).toHaveBeenCalledTimes(1);
    const request = send.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      protocol: "https:", hostname: "sts.us-west-2.amazonaws.com", method: "POST",
    });
    expect(request?.body).toContain("Action=AssumeRoleWithWebIdentity&");
  });

  it("fails a missing mailbox profile as credentials without asking the container for another identity", async () => {
    sharedProfiles("");
    vi.stubEnv("AWS_ACCESS_KEY_ID", undefined);
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", undefined);
    vi.stubEnv("AWS_WEB_IDENTITY_TOKEN_FILE", undefined);
    vi.stubEnv("AWS_ROLE_ARN", undefined);
    vi.stubEnv("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", undefined);
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
    let requests = 0;
    const fixture = createServer((_req, res) => {
      requests += 1;
      res.end(JSON.stringify({ AccessKeyId: "fake-task-id", SecretAccessKey: "fake-task-secret", Token: "fake-task-token" }));
    });
    await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    try {
      const address = fixture.address();
      if (address === null || typeof address === "string") throw new Error("expected a loopback port");
      vi.stubEnv("AWS_CONTAINER_CREDENTIALS_FULL_URI", `http://127.0.0.1:${String(address.port)}/credentials`);
      const store = createS3Store({
        bucket: "phone-bucket", region: "auto", profile: "missing-profile", endpoint: "https://storage.example",
      });
      const outcome = await store.presign("GET", "calls/x/index.html", 60_000).then(
        () => ({ cause: "signed" }),
        (error: unknown) => describeMailboxFailure(error),
      );
      expect(outcome).toEqual({ cause: "credentials", message: "storage credentials are missing, invalid or expired" });
      expect(requests).toBe(0);
    } finally {
      await new Promise<void>((resolve) => fixture.close(() => { resolve(); }));
    }
  });

  it.each([
    { endpoint: "https://storage.example", origin: "https://phone-bucket.storage.example" },
    { endpoint: undefined, origin: "https://phone-bucket.s3.us-west-2.amazonaws.com" },
  ])("omits automatic checksums on a PUT to $origin", async ({ endpoint, origin }) => {
    sharedProfiles("");
    vi.stubEnv("AWS_ENDPOINT_URL_S3", endpoint);
    vi.stubEnv("AWS_REQUEST_CHECKSUM_CALCULATION", "WHEN_SUPPORTED");
    const store = createS3Store({ bucket: "phone-bucket", region: "us-west-2" });
    const url = new URL(await store.presign("PUT", "calls/x/offer", 60_000, "application/octet-stream"));
    expect(url.origin).toBe(origin);
    expect([...url.searchParams.keys()].some((key) => key.startsWith("x-amz-checksum-"))).toBe(false);
    expect(url.searchParams.has("x-amz-sdk-checksum-algorithm")).toBe(false);
  });

  it("signs the PUT media type as well as the host", async () => {
    sharedProfiles("");
    const store = createS3Store({ bucket: "phone-bucket", region: "auto", endpoint: "https://storage.example" });
    const url = new URL(await store.presign("PUT", "calls/x/offer", 60_000, "application/octet-stream"));
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-type;host");
  });

  it.each([
    {
      endpoint: "https://fake-account.r2.cloudflarestorage.com",
      sdkEndpoint: undefined,
      hostname: "phone-bucket.fake-account.r2.cloudflarestorage.com",
      version: null,
    },
    {
      endpoint: undefined,
      sdkEndpoint: "https://fake-account.eu.r2.cloudflarestorage.com",
      hostname: "phone-bucket.fake-account.eu.r2.cloudflarestorage.com",
      version: null,
    },
    {
      endpoint: undefined,
      sdkEndpoint: undefined,
      hostname: "phone-bucket.s3.us-west-2.amazonaws.com",
      version: "ver-1",
    },
  ])("keeps the upload version for $hostname only when it can serve a version", async ({ endpoint, sdkEndpoint, hostname, version }) => {
    sharedProfiles("");
    vi.stubEnv("AWS_ENDPOINT_URL_S3", sdkEndpoint);
    // R2 can send the same header as S3 even though a versioned GET on R2 fails.
    const send = vi.spyOn(NodeHttpHandler.prototype, "handle").mockResolvedValue({
      response: { statusCode: 200, headers: { "x-amz-version-id": "ver-1" } },
    });
    const opts = storeFromEnv({ VOX_MAILBOX_BUCKET: "phone-bucket", AWS_REGION: "us-west-2", VOX_MAILBOX_ENDPOINT: endpoint });
    if (opts === null) throw new Error("the mailbox is configured");
    const store = createS3Store(opts);
    const key = "calls/x/index.html";
    const pageVersion = await store.putObject(key, new TextEncoder().encode("<!doctype html>"), "text/html");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ protocol: "https:", hostname, method: "PUT", path: `/${key}` });
    const url = new URL(await store.presign("GET", key, 60_000, undefined, pageVersion ?? undefined));
    expect(url.origin).toBe(`https://${hostname}`);
    expect(url.pathname).toBe(`/${key}`);
    expect.soft(pageVersion).toBe(version);
    expect(url.searchParams.get("versionId")).toBe(version);
  });

  it("refuses to presign a plaintext endpoint inherited from the SDK environment", async () => {
    vi.stubEnv("AWS_PROFILE", undefined);
    vi.stubEnv("AWS_ACCESS_KEY_ID", "fake-id");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fake-secret");
    vi.stubEnv("AWS_ENDPOINT_URL_S3", "http://fake-storage.example");
    const store = createS3Store({ bucket: "phone-bucket", region: "us-east-1" });
    await expect(store.presign("GET", "calls/x/index.html", 60_000)).rejects.toThrow(
      "The phone link storage endpoint must use HTTPS.",
    );
  });
});

describe("bounded S3 object reads", () => {
  it("cancels a 200 response that ignores Range as soon as the extra byte arrives", async () => {
    const requestRanges: (string | undefined)[] = [];
    let closed = false;
    const fixture = createServer((req, res) => {
      requestRanges.push(req.headers.range);
      if (req.url?.includes("/small") === true) {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.from([1, 2, 3]));
        return;
      }
      if (req.url?.includes("/empty") === true) {
        res.writeHead(200).end();
        return;
      }
      res.once("close", () => { closed = true; });
      // A proxy can send the first bytes immediately and keep the rest of a large body pending.
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.write(Buffer.from([1, 2]));
      res.write(Buffer.from([3, 4]));
    });
    await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    const address = fixture.address();
    if (address === null || typeof address === "string") throw new Error("expected a loopback port");
    const client = new S3Client({
      endpoint: `http://127.0.0.1:${String(address.port)}`,
      region: "us-east-1",
      credentials: { accessKeyId: "fake-id", secretAccessKey: "fake-secret" },
    });
    try {
      const store = createS3Store({ bucket: "phone-bucket", region: "us-east-1" }, client);
      const read = store.getObject("calls/x/offer", 3);
      const deadline = AbortSignal.timeout(1_000);
      const expired = new Promise<never>((_resolve, reject) => {
        deadline.addEventListener("abort", () => { reject(new Error("read waited for the oversized body to end")); }, { once: true });
      });
      await expect(Promise.race([read, expired])).rejects.toBeInstanceOf(ObjectTooLargeError);
      expect(requestRanges).toEqual(["bytes=0-3"]);
      await vi.waitFor(() => { expect(closed).toBe(true); });
      expect(await store.getObject("calls/x/small", 3)).toEqual(Buffer.from([1, 2, 3]));
      expect(await store.getObject("calls/x/empty", 3)).toHaveLength(0);
    } finally {
      client.destroy();
      fixture.closeAllConnections();
      await new Promise<void>((resolve) => fixture.close(() => { resolve(); }));
    }
  });
});

describe("the HTTPS storage fixture", () => {
  it("trusts a fresh loopback-only leaf for each fixture", async () => {
    const fixture = await startFakeS3();
    try {
      const certificate = new X509Certificate(readFileSync(fixture.certificatePath));
      expect(certificate.ca).toBe(false);
      expect(certificate.subjectAltName).toBe("IP Address:127.0.0.1");
      const other = await startFakeS3();
      try {
        const otherCertificate = new X509Certificate(readFileSync(other.certificatePath));
        expect(certificate.publicKey.equals(otherCertificate.publicKey)).toBe(false);
      } finally {
        await other.close();
      }
    } finally {
      await fixture.close();
    }
  });
});

describe("the phone-link guide", () => {
  it("names the signing information visible to an invitation recipient and the secrets held by the bridge", () => {
    const guide = readFileSync(new URL("../../../../docs/phone-link.md", import.meta.url), "utf8");
    const security = guide.split("## Security model")[1] ?? "";
    expect(security).toMatch(/bucket host/);
    expect(security).toMatch(/R2 account ID/);
    expect(security).toMatch(/access key ID/);
    expect(security).toMatch(/session token/);
    expect(security).toMatch(/storage secret access key/);
  });

  it("links from the README's phone link to its storage setup heading", () => {
    const readme = readFileSync(new URL("../../../../README.md", import.meta.url), "utf8");
    expect(/\[phone link\]\((#[^)]+)\)/.exec(readme)?.[1]).toBe("#optional-storage-for-the-phone-link");
    expect(readme).toMatch(/^## Optional: storage for the phone link$/m);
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
