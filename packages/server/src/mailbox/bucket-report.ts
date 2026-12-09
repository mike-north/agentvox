/**
 * What `vox doctor` says about the phone link's bucket: whether it keeps object versions (so a
 * link can pin its page) and whether the lifecycle rules the setup guide asks for are applied (so
 * leftover call objects and, where applicable, older versions expire). This module formats the
 * results without loading the SDK. `s3-store.ts` handles storage requests.
 *
 * The lines name settings and explain what the operator can verify. They never carry credentials
 * or identifying details about the bucket or its storage account.
 *
 * @see ../../../../docs/phone-link.md ("Bucket setup", "Pin the phone page")
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetBucketLifecycleConfiguration.html
 */

import { classifyMailboxFailure, describeMailboxFailure, InsecureMailboxEndpointError } from "./link-failure.js";

/** Whether a bucket keeps object versions. Unsupported is known from the R2 host without a probe. */
export type BucketVersioning = "Enabled" | "Suspended" | "Unversioned" | "Unsupported";

/** One lifecycle rule reduced to the fields the documented rules are judged by. */
export interface LifecycleRule {
  readonly enabled: boolean;
  /** The key prefix the rule covers: "" for the whole bucket, null when a tag or size filter narrows it some other way. */
  readonly prefix: string | null;
  /** Days after which a current object expires. */
  readonly expirationDays?: number;
  /** Whether the rule removes delete markers that no older version sits behind. */
  readonly expiredObjectDeleteMarker?: boolean;
  /** Days after which a noncurrent version expires. */
  readonly noncurrentDays?: number;
  /** How many newer noncurrent versions of a key the rule keeps; set, it holds versions back from expiring. */
  readonly newerNoncurrentVersions?: number;
}

/** What reading one bucket setting came to: its value, or why it could not be read, in words (see {@link describeReadFailure}). */
export type SettingRead<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

/** Describes a read using only recognized error classifications and the operation the caller named. */
export function describeReadFailure(err: unknown, operation: string): string {
  if (err instanceof InsecureMailboxEndpointError) return err.message;
  switch (classifyMailboxFailure(err)) {
    case "access-denied": return `AccessDenied; storage refused ${operation} on the bucket`;
    case "not-found": return "NoSuchBucket; the bucket does not exist";
    case "credentials": return describeMailboxFailure(err).message;
    case "unreachable": return "could not reach the storage service";
    case "unknown": return "the bucket setting could not be read";
  }
}

/**
 * The named R2 jurisdictions an operator can pass to Wrangler. Keeping these explicit prevents
 * the report from treating an account or bucket label as a jurisdiction.
 * @see https://developers.cloudflare.com/r2/reference/data-location/#available-jurisdictions
 * @internal
 */
export type R2Jurisdiction = "eu" | "fedramp" | "us";

/** A null rule list means no lifecycle configuration. An R2 refusal calls for a separate settings check in the bucket's jurisdiction. */
type LifecycleRead = SettingRead<readonly LifecycleRule[] | null> |
  { readonly ok: false; readonly r2AccessDenied: true; readonly jurisdiction: R2Jurisdiction | null };

/** The bucket settings `doctor` reports. */
export interface BucketSettings {
  readonly versioning: SettingRead<BucketVersioning>;
  readonly lifecycle: LifecycleRead;
}

/** The prefix under which the bridge keeps every mailbox object, and so where the rules must apply. */
const CALLS_PREFIX = "calls/";

/**
 * Whether a rule covers every key under `calls/`: enabled, and with a key prefix that `calls/`
 * starts with (`""`, `c`, `calls`, `calls/`). A rule narrowed by a tag or size filter does not.
 */
const coversCalls = (rule: LifecycleRule): boolean =>
  rule.enabled && rule.prefix !== null && CALLS_PREFIX.startsWith(rule.prefix);

/**
 * Names unmet lifecycle requirements using the setup guide's rule IDs. Each action can be supplied
 * by a separate enabled rule covering `calls/`. A bucket that has kept object versions also needs
 * noncurrent expiry and delete-marker cleanup, even when versioning is suspended.
 */
export function missingLifecycleRules(rules: readonly LifecycleRule[] | null, needsVersionCleanup = true): string[] {
  const covering = (rules ?? []).filter(coversCalls);
  const expiresCurrent = covering.some((rule) => rule.expirationDays !== undefined && rule.expirationDays <= 1);
  const expiresVersions = covering.some((rule) =>
    rule.noncurrentDays !== undefined && rule.noncurrentDays <= 1 && rule.newerNoncurrentVersions === undefined);
  const missing = [];
  if (!expiresCurrent || (needsVersionCleanup && !expiresVersions)) missing.push("expire-calls");
  if (needsVersionCleanup && !covering.some((rule) => rule.expiredObjectDeleteMarker === true)) {
    missing.push("remove-expired-delete-markers");
  }
  return missing;
}

/** Wording for a setting that could not be read. */
function unreadable(what: string, reason: string): string {
  return `Phone link bucket ${what}: could not be read (${reason})`;
}

/** Describes pinning and the available remedies for the bucket's versioning state. */
function versioningLine(read: SettingRead<BucketVersioning>): string {
  if (!read.ok) return unreadable("versioning", read.reason);
  switch (read.value) {
    case "Enabled":
      return "Phone link bucket versioning: enabled";
    case "Suspended":
      return 'Phone link bucket versioning: suspended, so its phone page is not pinned; turn versioning back on (docs/phone-link.md, "Pin the phone page")';
    case "Unversioned":
      return 'Phone link bucket versioning: never enabled, so its phone page is not pinned: anyone who can write to the bucket could swap the page under a link; turn versioning on once (docs/phone-link.md, "Pin the phone page")';
    case "Unsupported":
      return "Phone link bucket versioning: this storage does not keep object versions, so phone pages are not pinned; keep the bucket to a single writer (docs/phone-link.md)";
  }
}

/** Reports applicable rules only. A refusal leaves the rules and the bridge token's bucket scope unverified. */
function lifecycleLine(read: LifecycleRead, versioning: SettingRead<BucketVersioning>): string {
  if ("r2AccessDenied" in read) {
    const jurisdictionFlag = read.jurisdiction === null ? "" : ` --jurisdiction ${read.jurisdiction}`;
    return `Phone link bucket lifecycle rules: the storage token cannot read bucket settings. This is expected for an object-only token scoped to this bucket. If phone links also fail, check that the token is scoped to the configured bucket. Run npx wrangler r2 bucket lifecycle list <bucket>${jurisdictionFlag} with bucket administration access to see the rules.`;
  }
  if (!read.ok) return unreadable("lifecycle rules", read.reason);
  const needsVersionCleanup = versioning.ok && (versioning.value === "Enabled" || versioning.value === "Suspended");
  const missing = missingLifecycleRules(read.value, needsVersionCleanup);
  if (missing.length === 0) {
    return versioning.ok
      ? "Phone link bucket lifecycle rules: applied"
      : "Phone link bucket lifecycle rules: current-object expiry applied; version cleanup could not be checked";
  }
  const which = read.value === null ? "none are applied" : `missing ${missing.join(", ")}`;
  const remedy = needsVersionCleanup
    ? 'apply lifecycle.json so call objects and older versions expire (docs/phone-link.md, "Bucket setup")'
    : "configure call objects under calls/ to expire after one day (docs/phone-link.md)";
  const unverified = versioning.ok ? "" : "; version cleanup could not be checked";
  return `Phone link bucket lifecycle rules: ${which}; ${remedy}${unverified}`;
}

/** The report's two bucket lines, in a fixed order. */
export function bucketReportLines(settings: BucketSettings): string[] {
  return [versioningLine(settings.versioning), lifecycleLine(settings.lifecycle, settings.versioning)];
}
