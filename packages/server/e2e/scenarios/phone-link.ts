/**
 * A call placed from a phone link: the bridge mints a link through its own mailbox, the browser
 * opens it as a phone would, the call reaches the bridge through the run's LocalStack bucket, and
 * the branch question is asked and answered over it, as `what-branch` asks it on the companion
 * page.
 *
 * It checks what a phone user relies on: the link's page is the copy the bridge uploaded for this
 * mailbox; when the link pins that copy (a `versionId` in its URL), a later write to the page's key
 * does not change what the link serves; the tab that took the call is the phone page, not the
 * companion page; and the call was answered through the mailbox the link named. A bridge that
 * mints unpinned links still completes the call; the report then says the link was not pinned.
 *
 * It runs only when `VOX_E2E_LOCALSTACK_ENDPOINT` names a LocalStack (see `localstack.ts`); the
 * link's key never leaves the runner, which checks no record of the run holds it.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/RetrievingObjectVersions.html
 */
import { BRANCH_QUESTION, GIT_READS, SAY_TOOL, askWhichBranch } from "../harness/branch-question.js";
import { getText } from "../harness/localstack.js";
import type { Scenario } from "../harness/scenario.js";

/** The page key a mailbox's link names: `calls/<mailbox id>/index.html`. */
const PAGE_KEY = /^calls\/([^/]+)\/index\.html$/;

/** What the run writes over a pinned page's key: anything but the page, recognisably so. */
const DECOY_PAGE = "<!doctype html><title>call loop decoy</title><p>not the phone page</p>";

const phoneLink: Scenario = {
  name: "phone-link",
  summary: "A call placed from a phone link arrives through the mailbox, on the page uploaded for the link, and a spoken question's reply reaches the voice model.",
  tiers: ["A"],
  utterance: BRANCH_QUESTION,
  say: "mcp",
  caller: "phone-link",
  allowedTools: [...GIT_READS, SAY_TOOL.mcp],
  timeoutMs: 240_000,
  async run(ctx) {
    const phone = ctx.phone;
    if (phone === null) throw new Error("phone-link needs the runner's phone context");
    const link = await phone.mint();
    const mailboxId = PAGE_KEY.exec(link.key)?.[1] ?? null;
    ctx.check("the link names a mailbox's page in the run's bucket", mailboxId !== null, `page key ${link.key} at ${link.pageUrl.host}`);

    const upload = phone.mailbox.uploads.find((u) => u.key === link.key);
    ctx.check(
      "the bridge uploaded the link's page to the run's bucket",
      upload !== undefined && upload.contentType.startsWith("text/html") && upload.bytes > 0,
      upload === undefined ? `no upload to ${link.key} among ${String(phone.mailbox.uploads.length)}` : `${upload.key}: ${String(upload.bytes)} bytes of ${upload.contentType}, version ${upload.versionId ?? "none"}`,
    );

    if (link.versionId === null) {
      ctx.note("pin: the link names no page version; this bridge mints unpinned links");
      ctx.check("the link names no version but the uploaded page's", true, `not pinned: the URL has no versionId (the upload's version: ${upload?.versionId ?? "none"})`);
    } else {
      ctx.note(`pin: the link names page version ${link.versionId}`);
      ctx.check(
        "the link names no version but the uploaded page's",
        link.versionId === upload?.versionId,
        `link versionId ${link.versionId}; uploaded version ${upload?.versionId ?? "none"}`,
      );
      // The pin is what keeps a page swapped in later from reaching the phone: write one, then
      // read the link as the phone will.
      const decoyVersion = await phone.mailbox.overwrite(link.key, DECOY_PAGE, "text/html; charset=utf-8");
      const versions = await phone.mailbox.versionsOf(link.key);
      const served = await getText(link.pageUrl);
      ctx.check(
        "a later write to the page's key does not change what the link serves",
        served.status === 200 && !served.body.includes("call loop decoy") && Buffer.byteLength(served.body) === upload?.bytes,
        `after version ${decoyVersion ?? "none"} was written (${String(versions.length)} versions now), the link served HTTP ${String(served.status)}, ${String(Buffer.byteLength(served.body))} bytes (uploaded: ${String(upload?.bytes ?? 0)}), ${served.body.includes("call loop decoy") ? "the decoy" : "not the decoy"}`,
      );
    }

    await link.open();
    await ctx.chrome.waitUntil("the phone page", "document.querySelector('meta[name=\"agentvox-page\"]')?.content === 'remote'", 30_000);
    const where = await ctx.chrome.page.evaluate("location.origin + location.pathname");
    ctx.check(
      "the tab that places the call is the phone page, from the run's bucket",
      typeof where === "string" && where === `${link.pageUrl.origin}${link.pageUrl.pathname}`,
      `meta agentvox-page=remote at ${String(where)}`,
    );

    await ctx.startCall();
    const answered = await ctx.waitForEvent("the bridge to answer the phone's offer", (e) => e.kind === "mailbox.answered");
    ctx.check("the call arrived through the link's mailbox", answered.mailbox === mailboxId, `${answered.kind} for mailbox ${String(answered.mailbox)}: ${answered.msg}`);
    const answerKey = `calls/${mailboxId ?? "?"}/answer`;
    ctx.check(
      "the bridge left its answer in the mailbox",
      phone.mailbox.uploads.some((u) => u.key === answerKey),
      `uploads: ${phone.mailbox.uploads.map((u) => u.key).join(", ")}`,
    );

    await askWhichBranch(ctx, "mcp");
    await ctx.hangUp();
  },
};

export default phoneLink;
