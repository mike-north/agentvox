/**
 * The phone-link scenario's judgments: whether the link names the one page the bridge uploaded
 * for it, whether it pins that page's version, whether what it serves is the phone page and stays
 * so after a later write to the key, and whether the call that came up was the phone's, carried
 * through the link's mailbox. Each takes evidence the run already holds and returns a
 * {@link Check}; none touches the network.
 *
 * The run's bucket is always versioned, so every page upload has a version and an unpinned link
 * is a defect. The one exception is a run told to expect it (`--expect-unpinned`, for a checkout
 * that predates the pin), whose report then says the pin was waived.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/RetrievingObjectVersions.html
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { Upload } from "./localstack.js";
import type { Check } from "./scenario.js";

/** The marker of the companion page's phone copy (`scripts/build-remote.mjs`). */
export const REMOTE_PAGE_META = /<meta\s+name="agentvox-page"\s+content="remote"\s*\/?>/;

/** The page's one upload, when there was exactly one, and the check saying whether there was. */
export function pageUploadCheck(uploads: readonly Upload[], key: string): { readonly check: Check; readonly upload: Upload | null } {
  const writes = uploads.filter((u) => u.key === key);
  const upload = writes.length === 1 ? (writes[0] ?? null) : null;
  const ok = upload !== null && upload.contentType.startsWith("text/html") && upload.bytes > 0;
  return {
    upload,
    check: {
      name: "the bridge uploaded the link's page to the run's bucket exactly once",
      ok,
      evidence:
        writes.length === 1 && upload !== null
          ? `${upload.key}: ${String(upload.bytes)} bytes of ${upload.contentType}, version ${upload.versionId ?? "none"}`
          : `${String(writes.length)} uploads to ${key} (versions ${writes.map((w) => w.versionId ?? "none").join(", ") || "none"}) among ${String(uploads.length)}`,
    },
  };
}

/**
 * Whether the link pins the page version uploaded for it. A link with no version fails, as does an
 * upload with none (the bucket is versioned); `expectUnpinned` waives only a link that names no
 * version, and says so in the check's name.
 */
export function pinCheck(upload: Upload | null, linkVersionId: string | null, expectUnpinned: boolean): Check & { readonly pinned: boolean } {
  const name = "the link pins the page version uploaded for it";
  if (linkVersionId === null) {
    if (expectUnpinned) {
      return { name: `${name} (waived: --expect-unpinned)`, ok: true, pinned: false, evidence: `WAIVED: the link names no versionId; the upload's version is ${upload?.versionId ?? "none"}` };
    }
    return { name, ok: false, pinned: false, evidence: `the link names no versionId, though the run's bucket is versioned and the upload's version is ${upload?.versionId ?? "none"}` };
  }
  const ok = upload?.versionId !== null && upload?.versionId !== undefined && linkVersionId === upload.versionId;
  return { name, ok, pinned: true, evidence: `link versionId ${linkVersionId}; uploaded version ${upload?.versionId ?? "none"}` };
}

/** What a GET of the link answered. */
export interface Served {
  readonly status: number;
  readonly body: string;
}

/** Whether the link serves the phone page the bridge uploaded: its marker and its exact length. */
export function servedPageCheck(served: Served, upload: Upload | null): Check {
  const bytes = Buffer.byteLength(served.body);
  const marked = REMOTE_PAGE_META.test(served.body);
  return {
    name: "the link serves the phone page the bridge uploaded",
    ok: served.status === 200 && marked && upload !== null && bytes === upload.bytes,
    evidence: `HTTP ${String(served.status)}, ${String(bytes)} bytes (uploaded: ${String(upload?.bytes ?? 0)}), ${marked ? "with" : "without"} the agentvox-page=remote marker`,
  };
}

/** Whether what the link serves after a decoy is written over the key is what it served before. */
export function decoyCheck(before: Served, after: Served, decoy: string, versionsNow: number): Check {
  const same = after.status === 200 && after.body === before.body;
  return {
    name: "a later write to the page's key does not change what the link serves",
    ok: same,
    evidence: `after a decoy was written (${String(versionsNow)} versions now), the link served HTTP ${String(after.status)}, ${String(Buffer.byteLength(after.body))} bytes, ${same ? "the same page as before" : after.body === decoy ? "the decoy" : "a different page"}`,
  };
}

/**
 * Whether the call that came up after `sinceSeq` was the phone's through the link's mailbox: the
 * bridge answered an offer in `mailboxId`, and the voice session started for that offer's client,
 * which the bridge names `mailbox:<client>`.
 */
export function mailboxCallCheck(events: readonly LoggedEvent[], mailboxId: string | null, sinceSeq: number): Check {
  const name = "the call came up for the phone whose offer the link's mailbox carried";
  const answered = events.find((e) => e.seq > sinceSeq && e.kind === "mailbox.answered");
  const started = events.find((e) => e.seq > sinceSeq && e.kind === "voice.started");
  if (answered === undefined || started === undefined) {
    return { name, ok: false, evidence: `${answered === undefined ? "no mailbox.answered" : "no voice.started"} after event ${String(sinceSeq)}` };
  }
  const client = answered.surface ?? null;
  const ok = mailboxId !== null && answered.mailbox === mailboxId && client !== null && started.surface === `mailbox:${client}`;
  return {
    name,
    ok,
    evidence: `mailbox.answered for mailbox ${String(answered.mailbox)} (link's: ${String(mailboxId)}) from client ${String(client)}; voice.started for page ${String(started.surface)}`,
  };
}
