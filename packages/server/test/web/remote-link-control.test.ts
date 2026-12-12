/**
 * Unit tests for the page's remote-link control. Expected behavior is the request made on 2026-11-03,
 * by voice: opening the phone card assumes a link is wanted, so the QR code appears with no
 * second click; reopening reuses this page's pending link; a link pending from before the page
 * loaded counts as none; a refused mint sends nothing; a double click mints once; a failure
 * shows today's note and is not retried.
 */
import { describe, expect, it } from "vitest";
import { RemoteLinkControl, type MintOutcome } from "../../src/web/remote-link-control.js";

const LINK = { id: "mbx-1", link: "https://example.test/p#key", expiresAt: "2026-11-03T12:00:00.000Z" };

interface Harness {
  readonly control: RemoteLinkControl;
  readonly mints: { resolve: (o: MintOutcome) => void }[];
  readonly failures: string[];
  canMint: boolean;
}

function harness(canMint = true): Harness {
  const h: Harness = {
    mints: [],
    failures: [],
    canMint,
    control: new RemoteLinkControl({
      mint: () =>
        new Promise<MintOutcome>((resolve) => {
          h.mints.push({ resolve });
        }),
      canMint: () => h.canMint,
      onChange: () => undefined,
      onFailure: (m) => h.failures.push(m),
    }),
  };
  return h;
}

describe("RemoteLinkControl", () => {
  it("opening the card sends exactly one mint and then holds the link for the QR", async () => {
    const h = harness();
    const open = h.control.ensureLink();
    expect(h.mints).toHaveLength(1);
    expect(h.control.minting).toBe(true);
    h.mints[0]?.resolve({ ok: true, result: LINK });
    await open;
    expect(h.control.link).toEqual(LINK);
    expect(h.control.minting).toBe(false);
  });

  it("reopening while this page's link is still pending mints nothing", async () => {
    const h = harness();
    const first = h.control.ensureLink();
    h.mints[0]?.resolve({ ok: true, result: LINK });
    await first;
    h.control.observePending(LINK.id);
    void h.control.ensureLink();
    expect(h.mints).toHaveLength(1);
  });

  it("a link pending from before the page loaded counts as none: opening mints", () => {
    const h = harness();
    h.control.observePending("older-link-from-another-page");
    void h.control.ensureLink();
    expect(h.mints).toHaveLength(1);
  });

  it("a held link the bridge no longer shows as pending is dropped and reopening mints again", async () => {
    const h = harness();
    const first = h.control.ensureLink();
    h.mints[0]?.resolve({ ok: true, result: LINK });
    await first;
    h.control.observePending(null);
    expect(h.control.link).toBeNull();
    void h.control.ensureLink();
    expect(h.mints).toHaveLength(2);
  });

  it("sends nothing when minting is refused (canMint false)", () => {
    const h = harness(false);
    void h.control.ensureLink();
    void h.control.replaceLink();
    expect(h.mints).toHaveLength(0);
    expect(h.control.minting).toBe(false);
  });

  it("a double click mints once", () => {
    const h = harness();
    void h.control.ensureLink();
    void h.control.ensureLink();
    void h.control.replaceLink();
    expect(h.mints).toHaveLength(1);
  });

  it("New link replaces a held link with a second mint", async () => {
    const h = harness();
    const first = h.control.ensureLink();
    h.mints[0]?.resolve({ ok: true, result: LINK });
    await first;
    const second = h.control.replaceLink();
    expect(h.mints).toHaveLength(2);
    const next = { ...LINK, id: "mbx-2" };
    h.mints[1]?.resolve({ ok: true, result: next });
    await second;
    expect(h.control.link).toEqual(next);
  });

  it("a mint failure is reported once, holds no link and is not retried", async () => {
    const h = harness();
    const open = h.control.ensureLink();
    h.mints[0]?.resolve({ ok: false, message: "The bridge's storage credentials are missing, invalid or expired. Check the credentials configured for phone links, then try again." });
    // Not awaiting `open`: were a retry sent, it would never settle here.
    await new Promise((r) => setTimeout(r, 0));
    void open;
    expect(h.failures).toEqual(["The bridge's storage credentials are missing, invalid or expired. Check the credentials configured for phone links, then try again."]);
    expect(h.control.link).toBeNull();
    expect(h.mints).toHaveLength(1);
  });
});
