/**
 * Phone-link failures identify their cause without exposing upstream error text.
 * @see https://developers.cloudflare.com/r2/api/error-codes/#authentication-and-authorization-errors
 */
import { classifyMailboxFailure, describeLinkFailure, describeMailboxFailure } from "../../src/mailbox/link-failure.js";
import { describe, expect, it } from "vitest";

describe("phone link failure classification", () => {
  it.each(["CredentialsProviderError", "ExpiredToken", "ExpiredTokenException", "TokenRefreshRequired"])(
    "recognizes %s as unavailable credentials", (name) => {
      expect(describeLinkFailure({ name, message: "sensitive upstream detail" }).cause).toBe("credentials");
    },
  );
  it("recognizes policy and network failures by code as well as name", () => {
    expect(describeLinkFailure({ code: "AccessDenied" }).cause).toBe("access-denied");
    expect(describeLinkFailure({ code: "ECONNREFUSED" }).cause).toBe("unreachable");
  });
  it("uses a generic sentence for an unknown error, never the upstream message", () => {
    expect(describeLinkFailure({ name: "Unrecognized", message: "sensitive upstream detail" })).toEqual({
      cause: "unknown", message: "The phone link could not be made. Please try again.",
    });
  });
});

it("retries an injected credential provider after it fails, without replacing the S3 client", async () => {
  const { S3Client } = await import("@aws-sdk/client-s3");
  const { createS3Store } = await import("../../src/mailbox/s3-store.js");
  let available = false;
  const client = new S3Client({ region: "us-east-1", credentials: () => available
    ? Promise.resolve({ accessKeyId: "fake-key", secretAccessKey: "fake-secret" })
    : Promise.reject(Object.assign(new Error("synthetic failure"), { name: "CredentialsProviderError" })) });
  const store = createS3Store({ bucket: "fake-bucket", region: "us-east-1" }, client);
  await expect(store.credentialExpiry()).rejects.toMatchObject({ name: "CredentialsProviderError" });
  available = true;
  await expect(store.credentialExpiry()).resolves.toBeNull();
  await expect(store.presign("GET", "fake-key", 60_000)).resolves.toContain("X-Amz-Signature=");
  client.destroy();
});


describe("mailbox failure classification", () => {
  it.each(["name", "code"])("reports SignatureDoesNotMatch by %s without provider text", (field) => {
    const error = { [field]: "SignatureDoesNotMatch", message: "fake-provider-internal-value" };
    expect(classifyMailboxFailure(error)).toBe("credentials");
    expect(describeMailboxFailure(error)).toEqual({
      cause: "credentials",
      message: "storage rejected the request signature. Check the secret key",
    });
    expect(describeLinkFailure(error)).toEqual({
      cause: "credentials",
      message: "The storage rejected the request signature. Check the secret key.",
    });
  });

  it.each([
    ["CredentialsProviderError", "credentials"], ["AccessDenied", "access-denied"],
    ["ECONNREFUSED", "unreachable"], ["NoSuchBucket", "not-found"], ["Other", "unknown"],
  ] as const)("classifies %s without exposing storage identifiers", (code, cause) => {
    const detail = "fake-bucket arn:aws:s3:::fake-bucket https://fake.example request-id-123";
    const error = { code, message: detail };
    expect(classifyMailboxFailure(error)).toBe(cause);
    const result = describeMailboxFailure(error);
    expect(result.cause).toBe(cause);
    for (const value of ["fake-bucket", "arn:aws", "fake.example", "request-id-123"]) {
      expect(JSON.stringify(result)).not.toContain(value);
    }
  });
});
