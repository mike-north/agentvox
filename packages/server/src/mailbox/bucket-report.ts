/**
 * What `vox doctor` says about the phone link's bucket: whether it keeps object versions (so a
 * link can pin its page) and whether the lifecycle rules the setup guide asks for are applied (so
 * leftover call objects and older versions expire). Responsible for turning what S3 reported into
 * report lines; it reads nothing itself. Not responsible for talking to S3 (`s3-store.ts` does, and
 * is the only file here that loads the AWS SDK, so this module is safe for the lean install).
 *
 * The lines name settings and the one permission each read needs. They never carry a credential,
 * a bucket policy or the bucket's name.
 *
 * @see ../../../../docs/phone-link.md ("Bucket setup", "Pin the phone page")
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetBucketLifecycleConfiguration.html
 */

/** Whether a bucket keeps object versions, which is what lets a link pin the page it was minted for. */
export type BucketVersioning = "Enabled" | "Suspended" | "Unversioned";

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

/** Network error codes that mean S3 could not be reached, as opposed to S3 saying no. */
const NETWORK_ERROR_CODE = /^(E[A-Z]+|UND_ERR_[A-Z_]+)$/;

/**
 * Why a bucket read failed, in words: the class of the failure, from the error's name and code.
 * Never the error's message, which can carry a request id or an endpoint. The policy is blamed
 * only when S3 refused the read, and then `permission` is the one it needs.
 */
export function describeReadFailure(err: unknown, permission: string): string {
  const e = typeof err === "object" && err !== null ? (err as { name?: unknown; code?: unknown }) : {};
  const name = typeof e.name === "string" && e.name !== "" ? e.name : "an error";
  const code = typeof e.code === "string" ? e.code : "";
  if (name === "AccessDenied") return `AccessDenied; the bridge's policy needs ${permission} on the bucket`;
  if (name === "NoSuchBucket") return "NoSuchBucket; the bucket does not exist";
  if (name === "CredentialsProviderError") return "no AWS credentials in this environment";
  if (name === "TimeoutError" || name === "RequestTimeout") return "S3 did not answer in time";
  if (NETWORK_ERROR_CODE.test(code)) return `could not reach S3 (${code})`;
  return name;
}

/** The bucket settings `doctor` reports; a null rule list means the bucket has no lifecycle configuration at all. */
export interface BucketSettings {
  readonly versioning: SettingRead<BucketVersioning>;
  readonly lifecycle: SettingRead<readonly LifecycleRule[] | null>;
}

/** The prefix under which the bridge keeps every mailbox object, and so where the rules must apply. */
const CALLS_PREFIX = "calls/";

/** A documented lifecycle rule, by the name the setup guide gives it, and what makes a bucket's rules count as it. */
interface DocumentedRule {
  readonly id: string;
  readonly satisfiedBy: (rules: readonly LifecycleRule[]) => boolean;
}

/**
 * Whether a rule covers every key under `calls/`: enabled, and with a key prefix that `calls/`
 * starts with (`""`, `c`, `calls`, `calls/`). A rule narrowed by a tag or size filter does not.
 */
const coversCalls = (rule: LifecycleRule): boolean =>
  rule.enabled && rule.prefix !== null && CALLS_PREFIX.startsWith(rule.prefix);

/**
 * The rules `docs/phone-link.md` asks for. They are judged by what they do, not by their IDs or
 * how a bucket splits the actions across rules: each action only has to be done, within a day, by
 * some enabled rule that covers `calls/`. Not judged: an expiry by calendar date, and rules that
 * only differ in actions the guide does not ask for.
 */
export const DOCUMENTED_LIFECYCLE_RULES: readonly DocumentedRule[] = [
  {
    id: "expire-calls",
    satisfiedBy: (rules) => {
      const covering = rules.filter(coversCalls);
      return (
        covering.some((r) => r.expirationDays !== undefined && r.expirationDays <= 1) &&
        covering.some(
          (r) => r.noncurrentDays !== undefined && r.noncurrentDays <= 1 && r.newerNoncurrentVersions === undefined,
        )
      );
    },
  },
  {
    id: "remove-expired-delete-markers",
    satisfiedBy: (rules) => rules.filter(coversCalls).some((r) => r.expiredObjectDeleteMarker === true),
  },
];

/** The documented rules no rule in `rules` satisfies, by the guide's name for them. A null list is no configuration: all are missing. */
export function missingLifecycleRules(rules: readonly LifecycleRule[] | null): string[] {
  const present = rules ?? [];
  return DOCUMENTED_LIFECYCLE_RULES.filter((doc) => !doc.satisfiedBy(present)).map((doc) => doc.id);
}

/** Wording for a setting that could not be read. */
function unreadable(what: string, reason: string): string {
  return `Phone link bucket ${what}: could not be read (${reason})`;
}

/** The versioning line: what the bucket does, and for a bucket that does not keep versions, the one-time fix. */
function versioningLine(read: SettingRead<BucketVersioning>): string {
  if (!read.ok) return unreadable("versioning", read.reason);
  switch (read.value) {
    case "Enabled":
      return "Phone link bucket versioning: enabled";
    case "Suspended":
      return 'Phone link bucket versioning: suspended, so its phone page is not pinned; turn versioning back on (docs/phone-link.md, "Pin the phone page")';
    case "Unversioned":
      return 'Phone link bucket versioning: never enabled, so its phone page is not pinned: anyone who can write to the bucket could swap the page under a link; turn versioning on once (docs/phone-link.md, "Pin the phone page")';
  }
}

/** The lifecycle line: that the documented rules are applied, or which are not. */
function lifecycleLine(read: SettingRead<readonly LifecycleRule[] | null>): string {
  if (!read.ok) return unreadable("lifecycle rules", read.reason);
  const missing = missingLifecycleRules(read.value);
  if (missing.length === 0) return "Phone link bucket lifecycle rules: applied";
  const which = read.value === null ? "none are applied" : `missing ${missing.join(", ")}`;
  return `Phone link bucket lifecycle rules: ${which}; apply lifecycle.json so call objects and older versions expire (docs/phone-link.md, "Bucket setup")`;
}

/** The report's two bucket lines, in a fixed order. */
export function bucketReportLines(settings: BucketSettings): string[] {
  return [versioningLine(settings.versioning), lifecycleLine(settings.lifecycle)];
}
