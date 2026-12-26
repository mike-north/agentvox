/**
 * Sets the bridge's rejoin window, signing lifetime and proof rules. The call lifecycle owns
 * when the proof is rotated or discarded. Only the proof in force can authorize replacement.
 */
import { timingSafeEqual } from "node:crypto";
import { fromBase64Url, newKey, toBase64Url } from "./crypto.js";
import { ROUTE_REFRESH_MARGIN_MS } from "./link.js";

/** The requested drop window when the person has left the setting unset. */
export const DEFAULT_REJOIN_MINUTES = 60;

/** Time limit for a presigned URL using SigV4, shared by S3 and R2. */
const SIGV4_MAX_MS = 7 * 24 * 60 * 60_000;

/** The longest drop window that still leaves time for setup and final notice delivery. */
const MAX_REJOIN_MINUTES = Math.floor((SIGV4_MAX_MS - ROUTE_REFRESH_MARGIN_MS) / 60_000);

/** Standard call-time signing lifetime for calls using long-lived credentials. */
export const STATUS_URL_TTL_MS = 12 * 60 * 60_000;

/** Physical access to an unattended phone is sufficient to use its tab's remaining window. */
export const LONG_REJOIN_WARNING = "If you lose physical possession of your phone for that long, whoever holds it may be able to rejoin and talk to your agents.";

/** Ways to keep call-time signatures valid throughout a drop. */
export const REJOIN_SIGNING_ADVICE = "Use long-lived credentials such as an IAM user key or Cloudflare R2.";

/** An integer minute count keeps the environment setting unambiguous. */
export function phoneRejoinMinutes(value: string | undefined): number {
  if (value === undefined) return DEFAULT_REJOIN_MINUTES;
  const minutes = Number(value);
  if (!/^\d+$/.test(value) || minutes > MAX_REJOIN_MINUTES) {
    throw new Error(`VOX_PHONE_REJOIN_MINUTES must be a whole number from 0 to ${String(MAX_REJOIN_MINUTES)} (seven days minus the signing margin).`);
  }
  return minutes;
}

/** The callable lifetime of a signed route set at the moment it is issued. */
export function callRouteLifetime(minutes: number, credentialRemainingMs: number | null): number {
  return Math.max(0, Math.min(
    Math.max(STATUS_URL_TTL_MS, minutes * 60_000 + ROUTE_REFRESH_MARGIN_MS),
    SIGV4_MAX_MS,
    credentialRemainingMs ?? Infinity,
  ));
}

/** Bearer proof issued only to the handset that committed this call. */
export class RejoinClaim {
  #key: Uint8Array | null = newKey();

  /** Encoded proof for the claimant-only answer. */
  get proof(): string {
    if (this.#key === null) throw new Error("The phone claim has been discarded.");
    return toBase64Url(this.#key);
  }

  /** Compares uniformly for every well-formed proof of the same length. */
  matches(proof: string): boolean {
    try {
      const candidate = fromBase64Url(proof);
      return this.#key !== null && candidate.byteLength === this.#key.byteLength && timingSafeEqual(candidate, this.#key);
    } catch {
      return false;
    }
  }

  /** Promotes the proof already delivered with the committed replacement's SDP. */
  rotate(key: Uint8Array): void {
    this.discard();
    this.#key = key;
  }

  /** Removes the proof as soon as the call can no longer be continued. */
  discard(): void {
    this.#key?.fill(0);
    this.#key = null;
  }
}
