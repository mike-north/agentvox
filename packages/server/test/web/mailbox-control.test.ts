/**
 * Tests for the phone's control writes: each mute change is sealed under the control role's AAD
 * with a rising `seq` and PUT to the presigned control URL, in order, and failures never reject.
 * The laptop reads these in `MailboxService` (see the mailbox design's Status step).
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md
 */
import { describe, expect, it, vi } from "vitest";
import { open } from "../../src/mailbox/crypto.js";
import { CONTROL_SCHEMA, controlAad, offerAad, type MailboxLink } from "../../src/mailbox/link.js";
import { controlReporter } from "../../src/web/mailbox-control.js";

const LINK: MailboxLink = {
  v: 3,
  id: "mailbox-1",
  key: new Uint8Array(32).fill(9),
  offerPutUrl: "https://bucket.example/calls/m1/offer?sig=put",
  answerGetUrl: "https://bucket.example/calls/m1/answer?sig=get",
  statusGetUrl: "https://bucket.example/calls/m1/status?sig=status",
  controlPutUrl: "https://bucket.example/calls/m1/control?sig=control",
};

/** A fetch recording each PUT's URL, content type and body. */
function recordingFetch(fail = false): { fetchFn: typeof fetch; puts: { url: string; type: string; body: Uint8Array }[] } {
  const puts: { url: string; type: string; body: Uint8Array }[] = [];
  const fetchFn = vi.fn<typeof fetch>((input, init) => {
    if (fail) return Promise.reject(new Error("offline"));
    const headers = new Headers(init?.headers);
    puts.push({
      url: input instanceof Request ? input.url : input.toString(),
      type: headers.get("content-type") ?? "",
      body: new Uint8Array(init?.body as ArrayBuffer),
    });
    return Promise.resolve(new Response(null, { status: 200 }));
  });
  return { fetchFn, puts };
}

describe("controlReporter", () => {
  it("PUTs each mute change sealed for the control role, with a rising seq", async () => {
    const { fetchFn, puts } = recordingFetch();
    const report = controlReporter(LINK, fetchFn);
    if (report === null) throw new Error("expected a reporter");
    void report(true);
    await report(false);
    expect(puts.map((p) => p.url)).toEqual([LINK.controlPutUrl, LINK.controlPutUrl]);
    expect(puts.every((p) => p.type === "application/octet-stream")).toBe(true);
    const bodies = await Promise.all(
      puts.map(async (p) => CONTROL_SCHEMA.parse(JSON.parse(await open(LINK.key, controlAad(LINK.id), p.body)))),
    );
    expect(bodies).toEqual([
      { seq: 1, muted: true },
      { seq: 2, muted: false },
    ]);
  });

  it("does not seal controls that would open as an offer", async () => {
    const { fetchFn, puts } = recordingFetch();
    await controlReporter(LINK, fetchFn)?.(true);
    await expect(open(LINK.key, offerAad(LINK.id), puts[0]?.body ?? new Uint8Array())).rejects.toThrow();
  });

  it("never rejects when the PUT fails, and keeps writing later changes", async () => {
    const { fetchFn } = recordingFetch(true);
    const report = controlReporter(LINK, fetchFn);
    await expect(report?.(true)).resolves.toBeUndefined();
    await expect(report?.(false)).resolves.toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("has no reporter for a link without a control URL", () => {
    expect(controlReporter({ ...LINK, controlPutUrl: null })).toBeNull();
  });
});
