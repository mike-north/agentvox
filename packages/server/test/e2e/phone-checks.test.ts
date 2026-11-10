/**
 * The phone-link scenario's judgments, against the mistakes a bridge could make: a link that
 * drops its pin, one pinned to a stale or second upload, a page that is not the phone copy, a
 * decoy that reaches the link, and a call that came up for some page other than the mailbox's
 * phone.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/RetrievingObjectVersions.html
 */
import { describe, expect, it } from "vitest";
import type { Upload } from "../../e2e/harness/localstack.js";
import { decoyCheck, mailboxCallCheck, pageUploadCheck, pinCheck, servedPageCheck } from "../../e2e/harness/phone-checks.js";
import type { LoggedEvent } from "../../src/observability/events.js";

const KEY = "calls/abc123/index.html";
const PHONE_PAGE = '<!doctype html><html><head><meta name="agentvox-page" content="remote" /></head><body>call</body></html>';
const DECOY = "<!doctype html><title>decoy</title>";

function upload(versionId: string | null, body = PHONE_PAGE, key = KEY): Upload {
  return { key, contentType: "text/html; charset=utf-8", versionId, bytes: Buffer.byteLength(body) };
}

describe("the page upload", () => {
  it("is the one upload to the link's key", () => {
    const result = pageUploadCheck([upload("v1"), upload("v9", "x", "calls/abc123/offer")], KEY);
    expect(result.check.ok).toBe(true);
    expect(result.upload?.versionId).toBe("v1");
  });

  it("fails when the key was written twice, as when a stale page is uploaded before the real one", () => {
    const result = pageUploadCheck([upload("v-stale", DECOY), upload("v-real")], KEY);
    expect(result.check.ok).toBe(false);
    expect(result.upload).toBeNull();
  });

  it("fails when nothing was uploaded to the key", () => {
    expect(pageUploadCheck([upload("v1", PHONE_PAGE, "calls/other/index.html")], KEY).check.ok).toBe(false);
  });

  it("fails when the upload is not HTML", () => {
    const notHtml: Upload = { ...upload("v1"), contentType: "application/octet-stream" };
    expect(pageUploadCheck([notHtml], KEY).check.ok).toBe(false);
  });
});

describe("the pin", () => {
  it("holds when the link names the uploaded page's version", () => {
    const pin = pinCheck(upload("v1"), "v1", false);
    expect(pin).toMatchObject({ ok: true, pinned: true });
  });

  it("fails when the link names no version, though the bucket is versioned", () => {
    const pin = pinCheck(upload("v1"), null, false);
    expect(pin).toMatchObject({ ok: false, pinned: false, name: "the link pins the page version uploaded for it" });
  });

  it("fails when the link names a version other than the upload's", () => {
    expect(pinCheck(upload("v1"), "v0", false).ok).toBe(false);
  });

  it("fails when there is no single upload to compare against", () => {
    expect(pinCheck(null, "v1", false).ok).toBe(false);
  });

  it("fails when the upload has no version, since the run's bucket keeps versions", () => {
    expect(pinCheck(upload(null), "v1", false).ok).toBe(false);
  });

  it("is waived for an unpinned link only under --expect-unpinned, and its name says so", () => {
    const pin = pinCheck(upload("v1"), null, true);
    expect(pin.ok).toBe(true);
    expect(pin.pinned).toBe(false);
    expect(pin.name).toContain("waived: --expect-unpinned");
    expect(pin.evidence).toMatch(/^WAIVED/);
  });

  it("is not waived for a link pinned to the wrong version, even under --expect-unpinned", () => {
    expect(pinCheck(upload("v1"), "v0", true).ok).toBe(false);
  });
});

describe("the page the link serves", () => {
  it("is the uploaded phone page: its marker and its exact length", () => {
    expect(servedPageCheck({ status: 200, body: PHONE_PAGE }, upload("v1")).ok).toBe(true);
  });

  it("fails for a page without the phone page's marker, such as the companion page", () => {
    const companion = PHONE_PAGE.replace(' name="agentvox-page" content="remote"', ' charset="utf-8"');
    expect(servedPageCheck({ status: 200, body: companion }, upload("v1", companion)).ok).toBe(false);
  });

  it("fails for a page of another length than the upload", () => {
    expect(servedPageCheck({ status: 200, body: `${PHONE_PAGE} ` }, upload("v1")).ok).toBe(false);
  });

  it("fails for an error answer", () => {
    expect(servedPageCheck({ status: 403, body: PHONE_PAGE }, upload("v1")).ok).toBe(false);
  });
});

describe("a decoy written over the key", () => {
  it("leaves what the link serves unchanged", () => {
    expect(decoyCheck({ status: 200, body: PHONE_PAGE }, { status: 200, body: PHONE_PAGE }, DECOY, 2).ok).toBe(true);
  });

  it("fails when the link now serves the decoy", () => {
    const check = decoyCheck({ status: 200, body: PHONE_PAGE }, { status: 200, body: DECOY }, DECOY, 2);
    expect(check.ok).toBe(false);
    expect(check.evidence).toContain("the decoy");
  });

  it("fails when the link now serves any other page", () => {
    expect(decoyCheck({ status: 200, body: PHONE_PAGE }, { status: 200, body: `${PHONE_PAGE}!` }, DECOY, 2).ok).toBe(false);
  });
});

/** A logged event with only the fields the mailbox check reads. */
function event(seq: number, kind: string, ids: { mailbox?: string; surface?: string }): LoggedEvent {
  return { v: 1, ts: "2026-11-10T12:00:00.000Z", seq, run: "r", level: "info", src: "voice", kind, msg: "", data: {}, ...ids } as unknown as LoggedEvent;
}

describe("the call through the mailbox", () => {
  it("came up for the client whose offer the link's mailbox carried", () => {
    const events = [event(5, "mailbox.answered", { mailbox: "abc123", surface: "client-1" }), event(6, "voice.started", { surface: "mailbox:client-1" })];
    expect(mailboxCallCheck(events, "abc123", 4).ok).toBe(true);
  });

  it("fails when the voice session started for a page, not the mailbox's phone", () => {
    const events = [event(5, "mailbox.answered", { mailbox: "abc123", surface: "client-1" }), event(6, "voice.started", { surface: "page-7" })];
    expect(mailboxCallCheck(events, "abc123", 4).ok).toBe(false);
  });

  it("fails when the voice session started for another mailbox client", () => {
    const events = [event(5, "mailbox.answered", { mailbox: "abc123", surface: "client-1" }), event(6, "voice.started", { surface: "mailbox:client-2" })];
    expect(mailboxCallCheck(events, "abc123", 4).ok).toBe(false);
  });

  it("fails when the answered offer was in another mailbox", () => {
    const events = [event(5, "mailbox.answered", { mailbox: "zzz999", surface: "client-1" }), event(6, "voice.started", { surface: "mailbox:client-1" })];
    expect(mailboxCallCheck(events, "abc123", 4).ok).toBe(false);
  });

  it("counts only events after the call began, never an earlier call's", () => {
    const events = [event(2, "mailbox.answered", { mailbox: "abc123", surface: "client-1" }), event(3, "voice.started", { surface: "mailbox:client-1" })];
    expect(mailboxCallCheck(events, "abc123", 4).ok).toBe(false);
  });

  it("does not take an earlier call's answered offer for this call's", () => {
    const events = [event(2, "mailbox.answered", { mailbox: "abc123", surface: "client-1" }), event(6, "voice.started", { surface: "mailbox:client-1" })];
    expect(mailboxCallCheck(events, "abc123", 4).ok).toBe(false);
  });

  it("does not take an earlier call's voice session for this call's", () => {
    const events = [event(3, "voice.started", { surface: "mailbox:client-1" }), event(5, "mailbox.answered", { mailbox: "abc123", surface: "client-1" })];
    expect(mailboxCallCheck(events, "abc123", 4).ok).toBe(false);
  });
});
