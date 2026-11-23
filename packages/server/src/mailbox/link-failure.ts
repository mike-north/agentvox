/** Safe, actionable descriptions of failures while making a phone link. */

import type { PhoneLinkFailureCause } from "@agtvox/contracts";

/** Classifies only known error names and codes; upstream messages can contain sensitive details. */
export function describeLinkFailure(error: unknown): { cause: PhoneLinkFailureCause; message: string } {
  const e = typeof error === "object" && error !== null ? error as { name?: unknown; code?: unknown } : {};
  const values = [e.name, e.code];
  if (values.some((value) => typeof value === "string" && ["CredentialsProviderError", "ExpiredToken", "ExpiredTokenException", "TokenRefreshRequired"].includes(value))) {
    return { cause: "credentials", message: "Phone links need AWS credentials, and the bridge's have expired or are missing. Sign in to AWS again, then try the link." };
  }
  if (values.includes("AccessDenied")) {
    return { cause: "access-denied", message: "The bridge's AWS policy does not allow making a phone link." };
  }
  if (values.some((value) => typeof value === "string" && (/^(E[A-Z]+|UND_ERR_[A-Z_]+)$/.test(value) || ["TimeoutError", "RequestTimeout"].includes(value)))) {
    return { cause: "unreachable", message: "The bridge could not reach S3 to make a phone link. Check the connection and try again." };
  }
  return { cause: "unknown", message: "The phone link could not be made. Please try again." };
}
