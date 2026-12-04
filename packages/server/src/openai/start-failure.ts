/**
 * Converts OpenAI create failures into bridge-written surface copy and safe diagnostics.
 * Provider diagnostics are limited to HTTP status and validated type/code identifiers.
 * Authentication and access failures carry status alone. Provider message and param fields
 * never reach the page, terminal or event log.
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

/** A failed OpenAI create, with the upstream exception discarded at the API boundary. */
export class OpenAiCreateError extends Error {
  readonly status: number | null;
  readonly detail: OpenAiStartErrorDetail | undefined;

  constructor(err: unknown, credentials: { readonly apiKey: string; readonly projectId: string | null }) {
    super(startFailureReason(err));
    this.name = "OpenAiCreateError";
    this.status = startFailureStatus(err);
    this.detail = providerDetail(err, this.status, credentials);
  }
}

function providerDetail(
  err: unknown,
  status: number | null,
  credentials: { readonly apiKey: string; readonly projectId: string | null },
): OpenAiStartErrorDetail | undefined {
  if (status === null || status === 401 || status === 403 || !(err instanceof APIError)) return undefined;
  const body: unknown = err.error;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const fields = body as Record<string, unknown>;
  const type = identifier(fields["type"], credentials);
  const code = identifier(fields["code"], credentials);
  if (type === undefined && code === undefined) return undefined;
  return { ...(type === undefined ? {} : { type }), ...(code === undefined ? {} : { code }) };
}

function identifier(
  value: unknown,
  { apiKey, projectId }: { readonly apiKey: string; readonly projectId: string | null },
): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 64 || /[^a-z0-9_.-]/.test(value)) return undefined;
  if ((apiKey !== "" && value.includes(apiKey)) || (projectId && value.includes(projectId)) || redact(value) !== value) return undefined;
  return value;
}

/** A terminal hint for codes whose meaning the bridge can explain. */
export function startFailureHint(code: string | undefined): string | undefined {
  switch (code) {
    case "model_not_found":
    case "model_not_enabled":
      return "The requested model was not found or is not enabled for this project.";
    case "invalid_parameter":
    case "invalid_value":
    case "unsupported_value":
      return "OpenAI rejected a call parameter.";
    case "rate_limit_exceeded":
    case "concurrency_limit_exceeded":
      return "OpenAI reached a rate or concurrency limit. Try again in a moment.";
    default:
      return undefined;
  }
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
