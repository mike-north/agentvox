/**
 * Why a call could not start at OpenAI, in our own words, for the surface that asked.
 *
 * OpenAI's error text is never relayed: its 401 body echoes a masked form of the API key (its
 * first and last characters), and anything it sends is outside our control. So the reason is
 * chosen from the HTTP status alone, names the `.env` setting to check where one applies, and
 * carries the status so the person (or `vox doctor`'s reader) can tell the cases apart. The
 * upstream text stays out of every surface and every log line built from this reason. A 401 or 403
 * says to press Call again once `.env` is fixed: the next Call reads it again after either.
 *
 * It describes a start that failed; it is not the place for refusals the bridge decides itself
 * (a missing key, a call hung up while it was set up), which have their own messages.
 *
 * @see https://platform.openai.com/docs/guides/error-codes
 * @see ../../../../AGENTS.md ("Secrets stay on the laptop")
 */
import { APIConnectionError, APIError } from "openai";

/** The HTTP status OpenAI answered a failed start with; null when it was not reached or `err` is not OpenAI's. */
export function startFailureStatus(err: unknown): number | null {
  if (!(err instanceof APIError) || err instanceof APIConnectionError) return null;
  const status: unknown = err.status;
  return typeof status === "number" ? status : null;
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
