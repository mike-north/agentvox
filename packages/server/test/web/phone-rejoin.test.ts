/**
 * Exchanges replacement SDP and recovers the proof whose media commit a reload interrupted.
 * @see ../../../../docs/superpowers/specs/2026-12-09-phone-rejoin-design.md
 */
import { afterEach, expect, it, vi } from "vitest";
import { sealMailboxState } from "../../src/mailbox/call-objects.js";
import { newKey, toBase64Url } from "../../src/mailbox/crypto.js";
import { openRejoinOffer, sealRejoinAnswer, sealRejoinResponse } from "../../src/mailbox/rejoin-wire.js";
import type { RejoinOffer, RejoinRefusal } from "../../src/mailbox/rejoin-wire.js";
import { PhoneRejoin, PhoneRejoinEnded } from "../../src/web/phone-rejoin.js";
import { RejoinStore } from "../../src/web/rejoin-store.js";

afterEach(() => { vi.unstubAllGlobals(); });

function handset() {
  const key = newKey();
  const claim = toBase64Url(newKey());
  const rotated = toBase64Url(newKey());
  const id = "phone";
  const page = new URL(`https://bucket.example/calls/${id}/index.html`);
  const route = (slot: string) => new URL(slot, page).href;
  const expiresAt = Date.UTC(2099, 0, 1);
  const routes = { page: page.href, status: route("status"), media: route("media"), control: route("control"),
    rejoin: route("rejoin"), rejoinAnswer: route("rejoin-answer"), revision: 1, expiresAt };
  const store = new RejoinStore(null, page);
  store.save({ id, key: toBase64Url(key), claim, routes, rejoinUntil: expiresAt, windowMs: 3600_000, attempt: 0, seq: 0 });
  const offers: RejoinOffer[] = [];
  const objects = new Map<string, Uint8Array>();
  let refusal: RejoinRefusal | undefined;
  vi.stubGlobal("fetch", (async (url, init) => {
    const path = url instanceof Request ? url.url : String(url);
    if (path === routes.rejoin && init?.method === "PUT") {
      const offer = await openRejoinOffer(key, id, new Uint8Array(await new Response(init.body).arrayBuffer()));
      offers.push(offer);
      const outcome = refusal === undefined
        ? { accepted: await sealRejoinAnswer(Uint8Array.from(Buffer.from(offer.replyKey, "base64url")), id, offer.attempt, { sdp: "v=0 replacement", claim: rotated }) }
        : { refused: refusal };
      objects.set(routes.rejoinAnswer, await sealRejoinResponse(key, id, { attempt: offer.attempt, outcome }));
      return new Response(null);
    }
    const body = objects.get(path);
    return body === undefined ? new Response(null, { status: 404 }) : new Response(body.slice());
  }) satisfies typeof fetch);
  return { phone: new PhoneRejoin(store, () => undefined, () => true), store, key, id, claim, rotated, routes, objects, offers,
    refuse: (reason: RejoinRefusal | undefined) => { refusal = reason; } };
}

it.each(["busy", "failed-start"] as const)("retries an attempt refused as %s without retiring the tab proof", async (reason) => {
  const h = handset();
  const signal = new AbortController().signal;
  h.refuse(reason);
  const failure = await h.phone.exchange("v=0 first", "reload", signal).catch((err: unknown) => err);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(PhoneRejoinEnded);
  h.refuse(undefined);
  await expect(h.phone.exchange("v=0 next", "reload", signal)).resolves.toMatchObject({ sdp: "v=0 replacement" });
  expect(h.offers.map(({ attempt, claim }) => ({ attempt, claim }))).toEqual([
    { attempt: 1, claim: h.claim }, { attempt: 2, claim: h.claim },
  ]);
});

it("recovers the committed proof on reload before making a later offer", async () => {
  const h = handset();
  const entry = h.store.entry;
  if (entry === null) throw new Error("missing tab proof");
  h.store.save({ ...entry, attempt: 1, pending: { attempt: 1, claim: h.rotated } });
  h.objects.set(h.routes.status, await sealMailboxState(h.key, h.id, {
    run: "run", rev: 8, rejoinAttempt: 1, acks: [],
    state: {
      call: { phase: "live", media: "phone", placement: null }, muted: false, session: null,
      agent: { requests: [], lastEnded: null }, permission: null,
      features: { remoteLinks: true, voice: { missing: [] } },
    },
  }));
  const reloaded = new PhoneRejoin(h.store, () => undefined, () => true);
  await expect(reloaded.exchange("v=0 reload", "reload", new AbortController().signal))
    .resolves.toMatchObject({ sdp: "v=0 replacement" });
  expect(h.offers).toMatchObject([{ attempt: 2, claim: h.rotated }]);
  expect(h.store.entry?.pending).toBeUndefined();
});

it("learns a call-wide ending when reload interrupted commit and status was erased", async () => {
  const h = handset();
  const entry = h.store.entry;
  if (entry === null) throw new Error("missing tab proof");
  h.store.save({ ...entry, attempt: 1, pending: { attempt: 1, claim: h.rotated } });
  h.objects.set(h.routes.rejoinAnswer, await sealRejoinResponse(h.key, h.id, { attempt: 0, outcome: { refused: "revoked", continued: true } }));
  await expect(h.phone.exchange("v=0 reload", "reload", new AbortController().signal))
    .rejects.toThrow("The call continued elsewhere.");
  expect(h.offers).toHaveLength(0);
});
