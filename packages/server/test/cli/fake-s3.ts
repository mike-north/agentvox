/**
 * A stand-in S3 endpoint for `doctor`'s bucket checks: answers the two read-only bucket calls the
 * doctor makes, `GetBucketVersioning` (`GET /<bucket>/?versioning`) and
 * `GetBucketLifecycleConfiguration` (`GET /<bucket>/?lifecycle`), with XML the test chooses, and
 * records every request so a test can prove nothing else (no PUT) was sent.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetBucketVersioning.html
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetBucketLifecycleConfiguration.html
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const NS = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"';

/** What the stand-in answers to one call: a 200 body, or an S3 error code with its status. */
export type FakeAnswer =
  | { readonly body: string }
  | { readonly error: string; readonly status: number }
  | { readonly hang: true };

/** `GetBucketVersioning`'s body for `status`; undefined is a bucket that was never versioned. */
export function versioningAnswer(status?: "Enabled" | "Suspended"): FakeAnswer {
  const inner = status === undefined ? "" : `<Status>${status}</Status>`;
  return { body: `<VersioningConfiguration ${NS}>${inner}</VersioningConfiguration>` };
}

/** One lifecycle rule's XML, as `GetBucketLifecycleConfiguration` returns it. */
export interface FakeRule {
  readonly id: string;
  readonly prefix: string;
  readonly status?: "Enabled" | "Disabled";
  readonly expirationDays?: number;
  readonly deleteMarkers?: boolean;
  readonly noncurrentDays?: number;
}

/** `GetBucketLifecycleConfiguration`'s body for `rules`. */
export function lifecycleAnswer(rules: readonly FakeRule[]): FakeAnswer {
  const xml = rules
    .map((r) => {
      const expiration =
        r.expirationDays !== undefined
          ? `<Expiration><Days>${String(r.expirationDays)}</Days></Expiration>`
          : r.deleteMarkers === true
            ? "<Expiration><ExpiredObjectDeleteMarker>true</ExpiredObjectDeleteMarker></Expiration>"
            : "";
      const noncurrent =
        r.noncurrentDays === undefined
          ? ""
          : `<NoncurrentVersionExpiration><NoncurrentDays>${String(r.noncurrentDays)}</NoncurrentDays></NoncurrentVersionExpiration>`;
      return `<Rule><ID>${r.id}</ID><Filter><Prefix>${r.prefix}</Prefix></Filter><Status>${r.status ?? "Enabled"}</Status>${expiration}${noncurrent}</Rule>`;
    })
    .join("");
  return { body: `<LifecycleConfiguration ${NS}>${xml}</LifecycleConfiguration>` };
}

/** `GetBucketLifecycleConfiguration`'s body for hand-written `<Rule>` XML, for filter forms {@link lifecycleAnswer} does not emit. */
export function lifecycleRulesXml(rulesXml: string): FakeAnswer {
  return { body: `<LifecycleConfiguration ${NS}>${rulesXml}</LifecycleConfiguration>` };
}

/** The rules `docs/phone-link.md` documents, as a bucket would return them once they are applied. */
export const EXPIRE_CALLS: FakeRule = { id: "expire-calls", prefix: "calls/", expirationDays: 1, noncurrentDays: 1 };
/** The guide's second rule, which clears the delete markers expiry leaves behind. */
export const REMOVE_DELETE_MARKERS: FakeRule = {
  id: "remove-expired-delete-markers",
  prefix: "calls/",
  deleteMarkers: true,
};
/** Both documented rules. */
export const DOCUMENTED_RULES: readonly FakeRule[] = [EXPIRE_CALLS, REMOVE_DELETE_MARKERS];

/** The error S3 answers when a bucket has no lifecycle configuration. */
export const NO_LIFECYCLE: FakeAnswer = { error: "NoSuchLifecycleConfiguration", status: 404 };
/** Accepts the connection and never answers. */
export const HANG: FakeAnswer = { hang: true };
/** The error S3 answers when the identity may not read the setting. */
export const ACCESS_DENIED: FakeAnswer = { error: "AccessDenied", status: 403 };

/** A running stand-in: where to point `AWS_ENDPOINT_URL`, what it was asked, and how to stop it. */
export interface FakeS3 {
  readonly endpoint: string;
  /** Every request received, as `METHOD /path?query`. */
  readonly requests: string[];
  /**
   * The most requests left hanging (answered with {@link HANG}) that were open at the same time.
   * Reads under one shared deadline leave 2; reads with a deadline each, one after the other, 1.
   */
  peakHanging: number;
  answers: { versioning: FakeAnswer; lifecycle: FakeAnswer };
  close(): Promise<void>;
}

/** Starts the stand-in on a free loopback port; both settings default to a never-versioned bucket with no rules. */
export async function startFakeS3(): Promise<FakeS3> {
  const requests: string[] = [];
  const fake: FakeS3 = {
    endpoint: "",
    requests,
    peakHanging: 0,
    answers: { versioning: versioningAnswer(), lifecycle: NO_LIFECYCLE },
    close: () => Promise.resolve(),
  };
  let hanging = 0;
  const server: Server = createServer((req, res) => {
    requests.push(`${req.method ?? ""} ${req.url ?? ""}`);
    const url = req.url ?? "";
    const answer = url.includes("lifecycle") ? fake.answers.lifecycle : url.includes("versioning") ? fake.answers.versioning : null;
    if (answer === null) {
      res.writeHead(400).end();
    } else if ("hang" in answer) {
      // Leave the request open: the caller's own deadline is what ends it.
      hanging += 1;
      fake.peakHanging = Math.max(fake.peakHanging, hanging);
      // The response is never ended, so it closes only when the caller gives up on it.
      res.once("close", () => {
        hanging -= 1;
      });
    } else if ("body" in answer) {
      res.writeHead(200, { "content-type": "application/xml" }).end(answer.body);
    } else {
      res
        .writeHead(answer.status, { "content-type": "application/xml" })
        .end(`<Error><Code>${answer.error}</Code><Message>${answer.error}</Message></Error>`);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(fake, {
    endpoint: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  });
}
