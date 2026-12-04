/**
 * Classifies call-start failures for the requesting surface and extracts bounded provider detail
 * for local diagnostics. The surface gets bridge-written copy based on the HTTP status, since
 * OpenAI's body is untrusted and can echo credentials or request content.
 *
 * @see https://platform.openai.com/docs/guides/error-codes
 * @see ../../../../AGENTS.md ("Secrets stay on the laptop")
 */
import { APIConnectionError, APIError } from "openai";
import type { OpenAiStartErrorDetail } from "../observability/events.js";
import { redact } from "../observability/redact.js";

/** The HTTP status OpenAI answered a failed start with; null when it was not reached or `err` is not OpenAI's. */
export function startFailureStatus(err: unknown): number | null {
  if (!(err instanceof APIError) || err instanceof APIConnectionError) return null;
  const status: unknown = err.status;
  return typeof status === "number" ? status : null;
}

/**
 * The SDK exposes the parsed error object separately from its exception message and headers.
 * Redact before truncating so a cut through a credential cannot leave an unrecognized prefix.
 */
export function startFailureDetail(
  err: unknown,
  request: { readonly apiKey: string; readonly projectId: string | null; readonly sdpOffer: string },
): OpenAiStartErrorDetail | undefined {
  if (!(err instanceof APIError) || startFailureStatus(err) === null) return undefined;
  const body: unknown = err.error;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;

  const confidential = [
    request.apiKey,
    request.projectId,
    request.sdpOffer,
    ...request.sdpOffer.split(/\r\n|\n|\r/),
  ].filter((value): value is string => value !== null && value !== "");
  const fields = body as Record<string, unknown>;
  const detail: { -readonly [K in keyof OpenAiStartErrorDetail]: OpenAiStartErrorDetail[K] } = {};
  for (const field of ["type", "code", "param", "message"] as const) {
    const value = fields[field];
    if (value === null && (field === "code" || field === "param")) {
      detail[field] = null;
    } else if (typeof value === "string") {
      detail[field] = safeDetailText(value, confidential);
    }
  }
  return Object.keys(detail).length === 0 ? undefined : detail;
}

function safeDetailText(value: string, confidential: readonly string[]): string {
  // Reject oversized fields before scanning them. The SDK has already consumed the HTTP body.
  if (value.length > 16_384) return "[oversized provider detail]";
  if (confidential.some((part) => value.includes(part)) ||
      /\b(?:authorization|openai-(?:project|organization)|x-stainless-[\w-]+|user-agent|content-(?:type|length)|idempotency-key)\s*["']?\s*[:=]|\bv=0(?:\r|\n|\\[rn])/i.test(value)) {
    return "[redacted]";
  }
  const singleLine = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
  const redacted = String(redact(singleLine));
  // Keep the ellipsis separate so sink redaction cannot mistake it for a masked key suffix.
  return redacted.length > 500 ? `${redacted.slice(0, 498).replace(/\p{Cs}/gu, "�")} …` : redacted;
}

/** The reason a failed call start reports, from `err` (what opening the voice session threw). */
export function startFailureReason(err: unknown): string {
  // A connection error is an APIError without a status, so it is told apart first.
  if (err instanceof APIConnectionError) {
    return "Couldn't reach OpenAI to start the call: check this laptop's internet connection.";
  }
  const status = startFailureStatus(err);
  if (status === null) return "The call couldn't start at OpenAI. Try again.";
  if (status === 401) return "The OpenAI key was refused (401): check OPENAI_API_KEY in .env, then press Call again.";
  if (status === 403) return "OpenAI refused voice access (403): check OPENAI_PROJECT_ID in .env, then press Call again.";
  if (status === 429) return "OpenAI is limiting requests (429): wait a moment, then try again.";
  if (status >= 500) return `OpenAI's voice service failed (${String(status)}): try again in a moment.`;
  return `OpenAI refused the call (${String(status)}).`;
}
