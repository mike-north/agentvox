/**
 * A call placed from a phone link: the bridge mints a link through its own mailbox, the browser
 * opens it as a phone would, the call reaches the bridge through the run's LocalStack bucket, and
 * the branch question is asked and answered over it, as `what-branch` asks it on the companion
 * page.
 *
 * It checks what a phone user relies on (`phone-checks.ts` judges each): the bridge uploaded the
 * link's page once; the link pins that upload's version (a `versionId` in its URL) and serves the
 * phone page; a later write to the page's key does not change what it serves; the tab that took
 * the call is the phone page, not the companion page; and the call came up for the phone whose
 * offer the link's mailbox carried. An unpinned link fails the run, unless the run was started
 * with `--expect-unpinned` (a checkout that predates the pin), and then its report says the pin
 * was waived.
 *
 * It runs only when `VOX_E2E_LOCALSTACK_ENDPOINT` names a LocalStack (see `localstack.ts`); the
 * link's key never leaves the runner, which checks no record of the run holds it.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/RetrievingObjectVersions.html
 */
import { BRANCH_QUESTION, GIT_READS, SAY_TOOL, askWhichBranch } from "../harness/branch-question.js";
import { getText } from "../harness/localstack.js";
import { decoyCheck, mailboxCallCheck, pageUploadCheck, pinCheck, servedPageCheck } from "../harness/phone-checks.js";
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

    const page = pageUploadCheck(phone.mailbox.uploads, link.key);
    ctx.check(page.check.name, page.check.ok, page.check.evidence);
    const pin = pinCheck(page.upload, link.versionId, phone.expectUnpinned);
    ctx.check(pin.name, pin.ok, pin.evidence);
    ctx.note(pin.pinned ? `pin: the link names page version ${String(link.versionId)}` : `pin: the link names no page version${phone.expectUnpinned ? " (waived by --expect-unpinned)" : ""}`);

    // Read the link as the phone will: it must serve the phone page that was uploaded.
    const before = await getText(link.pageUrl);
    const served = servedPageCheck(before, page.upload);
    ctx.check(served.name, served.ok, served.evidence);
    if (pin.pinned) {
      // The pin is what keeps a page swapped in later from reaching the phone: write one, then
      // read the link again. (An unpinned link would serve the decoy and break the call.)
      await phone.mailbox.overwrite(link.key, DECOY_PAGE, "text/html; charset=utf-8");
      const versions = await phone.mailbox.versionsOf(link.key);
      const after = await getText(link.pageUrl);
      const decoy = decoyCheck(before, after, DECOY_PAGE, versions.length);
      ctx.check(decoy.name, decoy.ok, decoy.evidence);
    }

    // The phone page dials as it loads, so the call's events are those after this point.
    const sinceSeq = ctx.bridge.events.at(-1)?.seq ?? 0;
    await link.open();
    await ctx.chrome.waitUntil("the phone page", "document.querySelector('meta[name=\"agentvox-page\"]')?.content === 'remote'", 30_000);
    const where = await ctx.chrome.page.evaluate("location.origin + location.pathname");
    ctx.check(
      "the tab that places the call is the phone page, from the run's bucket",
      typeof where === "string" && where === `${link.pageUrl.origin}${link.pageUrl.pathname}`,
      `meta agentvox-page=remote at ${String(where)}`,
    );

    await ctx.startCall(sinceSeq);
    await ctx.waitForEvent("the bridge to answer the phone's offer", (e) => e.seq > sinceSeq && e.kind === "mailbox.answered");
    const carried = mailboxCallCheck(ctx.bridge.events, mailboxId, sinceSeq);
    ctx.check(carried.name, carried.ok, carried.evidence);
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
