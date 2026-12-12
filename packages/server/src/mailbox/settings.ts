/**
 * Resolves the phone mailbox's storage settings without loading the SDK or contacting storage.
 * The caller supplies the effective settings, with shell values taking precedence over the file.
 */
import { optional } from "../util/optional.js";

/** The private bucket and the settings its client uses to reach it and sign requests. @internal */
export interface S3StoreOptions {
  readonly bucket: string;
  /** The bucket's signing region, including `auto` for Cloudflare R2. */
  readonly region: string;
  /** An explicit HTTPS origin that takes precedence over the SDK's endpoint resolution. */
  readonly endpoint?: string;
  /** Shared-config profile selected for this client without changing the default AWS identity. */
  readonly profile?: string;
}

/** The same fixed diagnostic is safe in logs, configuration reports and mint refusals. @internal */
export const INVALID_MAILBOX_ENDPOINT =
  "VOX_MAILBOX_ENDPOINT must be an HTTPS origin with no path, query, fragment or user information.";

/** A supplied endpoint was refused, so the bridge can start with phone links disabled. @internal */
export class InvalidMailboxEndpointError extends Error {
  constructor() {
    super(INVALID_MAILBOX_ENDPOINT);
    this.name = "InvalidMailboxEndpointError";
  }
}

/**
 * Reads mailbox configuration. An empty endpoint or profile leaves the SDK's defaults in place.
 * Refuses an invalid endpoint even when another setting is missing so the operator can fix it.
 * A missing bucket or signing region leaves the bridge local-only.
 * @internal
 */
export function storeFromEnv(env: Readonly<Record<string, string | undefined>>): S3StoreOptions | null {
  const rawEndpoint = env["VOX_MAILBOX_ENDPOINT"];
  let endpoint: string | undefined;
  if (rawEndpoint) {
    // Check the original form before URL normalization can hide dot segments or empty URL fields.
    const originOnly = /^https:\/\/[^\p{Cc}\s/?#@\\]+\/?(?![\s\S])/iu;
    const url = originOnly.test(rawEndpoint) ? URL.parse(rawEndpoint) : null;
    if (url === null) throw new InvalidMailboxEndpointError();
    endpoint = url.origin;
  }
  const bucket = env["VOX_MAILBOX_BUCKET"];
  const region = env["AWS_REGION"];
  const profile = env["VOX_MAILBOX_PROFILE"];
  if (!bucket || !region) return null;
  return { bucket, region, ...optional({ endpoint, profile: profile === "" ? undefined : profile }) };
}
