/** Classifies mailbox failures without exposing upstream diagnostic text; minting adds its own actionable wording. */

import type { MailboxFailureCause, PhoneLinkFailureCause } from "@agtvox/contracts";

/** The SDK resolved a non-HTTPS endpoint. No request is sent and no URL is issued. @internal */
export class InsecureMailboxEndpointError extends Error {
  constructor() {
    super("The phone link storage endpoint must use HTTPS.");
    this.name = "InsecureMailboxEndpointError";
  }
}

/** Safe diagnostic for a signature mismatch, whose provider message can include request details. */
const REJECTED_SIGNATURE = "storage rejected the request signature. Check the secret key";

/** S3 and R2 report the same signature mismatch, which the SDK can expose as a name or code. */
function isSignatureMismatch(error: unknown): boolean {
  return typeof error === "object" && error !== null && (
    ("name" in error && error.name === "SignatureDoesNotMatch") ||
    ("code" in error && error.code === "SignatureDoesNotMatch")
  );
}

/**
 * Classifies storage failures without exposing arbitrary upstream names, codes or messages.
 * @see https://developers.cloudflare.com/r2/api/error-codes/#authentication-and-authorization-errors
 */
export function classifyMailboxFailure(error: unknown): Exclude<MailboxFailureCause, "invalid-object"> {
  if (isSignatureMismatch(error)) return "credentials";
  const e = typeof error === "object" && error !== null ? error as { name?: unknown; code?: unknown } : {};
  const values = [e.name, e.code];
  if (values.some((value) => typeof value === "string" && ["CredentialsProviderError", "ExpiredToken", "ExpiredTokenException", "TokenRefreshRequired", "Unauthorized"].includes(value))) return "credentials";
  if (values.includes("AccessDenied")) return "access-denied";
  if (values.some((value) => value === "NoSuchBucket" || value === "NotFound" || value === "NoSuchKey")) return "not-found";
  if (values.some((value) => typeof value === "string" && (/^(E[A-Z]+|UND_ERR_[A-Z_]+)$/.test(value) || ["TimeoutError", "RequestTimeout"].includes(value)))) return "unreachable";
  return "unknown";
}

/** Safe generic wording for a failure whose operation is named by its caller. */
export function describeMailboxFailure(error: unknown): { cause: MailboxFailureCause; message: string } {
  if (error instanceof InsecureMailboxEndpointError) return { cause: "unknown", message: error.message };
  if (isSignatureMismatch(error)) return { cause: "credentials", message: REJECTED_SIGNATURE };
  const cause = classifyMailboxFailure(error);
  const messages = {
    credentials: "storage credentials are missing, invalid or expired",
    "access-denied": "access was denied",
    unreachable: "the service could not be reached",
    "not-found": "the resource was not found",
    unknown: "the operation could not be completed",
  };
  return { cause, message: messages[cause] };
}

/** Classifies mint failures without carrying upstream diagnostic text across the boundary. */
export function describeLinkFailure(error: unknown): { cause: PhoneLinkFailureCause; message: string } {
  if (error instanceof InsecureMailboxEndpointError) return { cause: "unknown", message: error.message };
  if (isSignatureMismatch(error)) return { cause: "credentials", message: `The ${REJECTED_SIGNATURE}.` };
  const classified = classifyMailboxFailure(error);
  const cause = classified === "not-found" ? "unknown" : classified;
  const messages = {
    credentials: "The bridge's storage credentials are missing, invalid or expired. Check the credentials configured for phone links, then try again.",
    "access-denied": "The storage service denied access while the bridge was making a phone link.",
    unreachable: "The bridge could not reach the storage service to make a phone link. Check the connection and try again.",
    unknown: "The phone link could not be made. Please try again.",
  };
  return { cause, message: messages[cause] };
}
