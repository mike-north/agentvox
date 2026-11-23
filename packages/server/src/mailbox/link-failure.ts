/** Classifies mailbox failures without exposing upstream diagnostic text; minting adds its own actionable wording. */

import type { MailboxFailureCause, PhoneLinkFailureCause } from "@agtvox/contracts";

/** Classifies storage failures without exposing arbitrary upstream names, codes or messages. */
export function classifyMailboxFailure(error: unknown): Exclude<MailboxFailureCause, "invalid-object"> {
  const e = typeof error === "object" && error !== null ? error as { name?: unknown; code?: unknown } : {};
  const values = [e.name, e.code];
  if (values.some((value) => typeof value === "string" && ["CredentialsProviderError", "ExpiredToken", "ExpiredTokenException", "TokenRefreshRequired"].includes(value))) return "credentials";
  if (values.includes("AccessDenied")) return "access-denied";
  if (values.some((value) => value === "NoSuchBucket" || value === "NotFound" || value === "NoSuchKey")) return "not-found";
  if (values.some((value) => typeof value === "string" && (/^(E[A-Z]+|UND_ERR_[A-Z_]+)$/.test(value) || ["TimeoutError", "RequestTimeout"].includes(value)))) return "unreachable";
  return "unknown";
}

/** Safe generic wording for a failure whose operation is named by its caller. */
export function describeMailboxFailure(error: unknown): { cause: MailboxFailureCause; message: string } {
  const cause = classifyMailboxFailure(error);
  const messages = {
    credentials: "AWS credentials are missing or expired",
    "access-denied": "access was denied",
    unreachable: "the service could not be reached",
    "not-found": "the resource was not found",
    unknown: "the operation could not be completed",
  };
  return { cause, message: messages[cause] };
}

/** Classifies mint failures without carrying upstream diagnostic text across the boundary. */
export function describeLinkFailure(error: unknown): { cause: PhoneLinkFailureCause; message: string } {
  const classified = classifyMailboxFailure(error);
  const cause = classified === "not-found" ? "unknown" : classified;
  const messages = {
    credentials: "Phone links need AWS credentials, and the bridge's have expired or are missing. Sign in to AWS again, then try the link.",
    "access-denied": "The bridge's AWS policy does not allow making a phone link.",
    unreachable: "The bridge could not reach S3 to make a phone link. Check the connection and try again.",
    unknown: "The phone link could not be made. Please try again.",
  };
  return { cause, message: messages[cause] };
}
