/**
 * Tests for the laptop-side MailboxService: minting a pairing link into the S3 mailbox, polling for
 * the phone's sealed offer, and dropping a sealed answer (or a busy refusal) back.
 *
 * Runs against the in-memory fake store with fake timers pinned to 2026-11-01T10:00:00Z, so TTLs and
 * expiry instants are exact. Offers are sealed with the key decoded from the minted link, exactly as
 * the phone would.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html (403 vs 404 without s3:ListBucket)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { open, seal } from "../../src/mailbox/crypto.js";
import {
  ROUTES_META_NAME,
  answerAad,
  decodeLink,
  embedRoutes,
  offerAad,
  openRoutes,
  type LinkTicket,
  type MailboxLink,
} from "../../src/mailbox/link.js";
import {
  MAILBOX_URL_TTL_MS,
  MAX_OFFER_BYTES,
  MailboxBusyError,
  MailboxService,
  OFFER_POLL_MS,
  type LiveCall,
  type MailboxServiceOptions,
} from "../../src/mailbox/mailbox.js";
import type { MailboxStore } from "../../src/mailbox/s3-store.js";
import { fakeStore, type FakeStore } from "./fake-store.js";

const NOW = new Date("2026-11-01T10:00:00.000Z");
const PAGE_HTML = "<!doctype html><html><head><title>call</title></head><body></body></html>";
const PAGE = new TextEncoder().encode(PAGE_HTML);

/** A service under test plus the knobs and recorders the tests drive it through. */
interface Harness {
  readonly fake: FakeStore;
  readonly service: MailboxService;
  readonly answerOffer: ReturnType<typeof vi.fn<(sdp: string, clientId: string) => Promise<string>>>;
  readonly logs: { level: string; message: string }[];
  /** Mutable call state the service sees through `liveCall`. */
  readonly call: { live: LiveCall };
  /** Spy passed as `handOver`; ends the laptop call (sets `call.live` to "none"). */
  readonly handOver: ReturnType<typeof vi.fn<() => Promise<void>>>;
  /** Spy passed as `onChanged`. */
  readonly onChanged: ReturnType<typeof vi.fn<() => void>>;
  /** Spy passed as `abortCall`; resolves immediately. */
  readonly abortCall: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

/** Builds a service over the fake store (or a store derived from it) whose `answerOffer` returns "answer". */
function harness(overrides: { fake?: FakeStore; store?: MailboxStore } = {}): Harness {
  const fake = overrides.fake ?? fakeStore();
  const answerOffer = vi.fn<(sdp: string, clientId: string) => Promise<string>>(() => Promise.resolve("answer"));
  const logs: { level: string; message: string }[] = [];
  const call: { live: LiveCall } = { live: "none" };
  const handOver = vi.fn<() => Promise<void>>(() => {
    call.live = "none";
    return Promise.resolve();
  });
  const onChanged = vi.fn<() => void>();
  const abortCall = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const opts: MailboxServiceOptions = {
    store: overrides.store ?? fake.store,
    pageHtml: () => Promise.resolve(PAGE),
    answerOffer,
    liveCall: () => call.live,
    handOver,
    abortCall,
    log: (level, message) => logs.push({ level, message }),
    onChanged,
  };
  return { fake, service: new MailboxService(opts), answerOffer, logs, call, handOver, onChanged, abortCall };
}

function linkOf(link: string): LinkTicket {
  const decoded = decodeLink(new URL(link).hash);
  if (!decoded) throw new Error("link did not decode");
  return decoded;
}

/** The sealed routes `<meta>` content of the page copy uploaded for `ticket`. */
function sealedRoutesIn(fake: FakeStore, ticket: LinkTicket): string {
  const page = fake.objects.get(`calls/${ticket.id}/index.html`);
  if (!page) throw new Error("no page uploaded");
  const match = new RegExp(`<meta name="${ROUTES_META_NAME}" content="([A-Za-z0-9_-]+)" />`).exec(
    new TextDecoder().decode(page),
  );
  if (!match?.[1]) throw new Error("page carries no routes");
  return match[1];
}

/** Resolves a minted link the way the phone does: ticket from the fragment, routes from the page. */
async function resolvedLink(fake: FakeStore, link: string): Promise<MailboxLink> {
  const ticket = linkOf(link);
  return openRoutes(ticket, sealedRoutesIn(fake, ticket));
}

async function putOffer(fake: FakeStore, link: LinkTicket, plaintext: string): Promise<void> {
  fake.objects.set(`calls/${link.id}/offer`, await seal(link.key, offerAad(link.id), plaintext));
}

async function tick(): Promise<void> {
  await vi.advanceTimersByTimeAsync(OFFER_POLL_MS);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("MailboxService.mint", () => {
  it("uploads the page to calls/<id>/index.html as UTF-8 HTML carrying the sealed routes", async () => {
    const putObject = vi.fn<MailboxStore["putObject"]>(() => Promise.resolve());
    const fake = fakeStore();
    const h = harness({ fake, store: { ...fake.store, putObject } });
    const minted = await h.service.mint();
    const [key, body, contentType] = putObject.mock.calls[0] ?? [];
    expect(key).toBe(`calls/${minted.id}/index.html`);
    expect(contentType).toBe("text/html; charset=utf-8");
    const html = new TextDecoder().decode(body);
    const sealed = /content="([A-Za-z0-9_-]+)"/.exec(html)?.[1] ?? "";
    // The page is the bundled page with only the routes tag added before </head>.
    expect(html).toBe(embedRoutes(PAGE_HTML, sealed));
    h.service.stop();
  });

  it("links to the presigned page, whose sealed routes carry the offer PUT and answer GET URLs at the full TTL", async () => {
    const h = harness();
    const minted = await h.service.mint();
    const { id } = minted;
    expect(minted.link.startsWith(`https://fake.s3/calls/${id}/index.html?m=GET&ttl=900000#m=2.${id}.`)).toBe(true);
    const link = await resolvedLink(h.fake, minted.link);
    expect(link.id).toBe(id);
    expect(link.offerPutUrl).toBe(`https://fake.s3/calls/${id}/offer?m=PUT&ttl=900000`);
    expect(link.answerGetUrl).toBe(`https://fake.s3/calls/${id}/answer?m=GET&ttl=900000`);
    expect(minted.expiresAt).toBe("2026-11-01T10:15:00.000Z");
    expect(h.service.status()).toEqual({
      pending: { id, link: minted.link, expiresAt: "2026-11-01T10:15:00.000Z" },
      remoteLive: false,
    });
    h.service.stop();
  });

  it("shortens the TTL to the credential expiry and warns", async () => {
    const h = harness({ fake: fakeStore({ credentialExpiry: new Date("2026-11-01T10:05:00.000Z") }) });
    const minted = await h.service.mint();
    expect(minted.link.startsWith(`https://fake.s3/calls/${minted.id}/index.html?m=GET&ttl=300000#`)).toBe(true);
    expect((await resolvedLink(h.fake, minted.link)).offerPutUrl).toBe(`https://fake.s3/calls/${minted.id}/offer?m=PUT&ttl=300000`);
    expect(minted.expiresAt).toBe("2026-11-01T10:05:00.000Z");
    expect(h.logs.some((l) => l.level === "warn")).toBe(true);
    h.service.stop();
  });

  it("refuses to mint when the AWS credential has already expired", async () => {
    const h = harness({ fake: fakeStore({ credentialExpiry: new Date("2026-11-01T09:59:00.000Z") }) });
    await expect(h.service.mint()).rejects.toThrow(/credential has expired/);
    expect(h.service.status().pending).toBeNull();
  });

  it("rejects with MailboxBusyError while a phone holds the call", async () => {
    const h = harness();
    h.call.live = "phone";
    await expect(h.service.mint()).rejects.toBeInstanceOf(MailboxBusyError);
    expect(h.service.status().pending).toBeNull();
  });

  it("mints during a laptop call, without touching that call", async () => {
    const h = harness();
    h.call.live = "laptop";
    const minted = await h.service.mint();
    expect(h.service.status().pending?.id).toBe(minted.id);
    expect(h.handOver).not.toHaveBeenCalled();
    h.service.stop();
  });

  it("a second mint replaces the first, whose offer is never read", async () => {
    const fake = fakeStore();
    const getObject = vi.fn<MailboxStore["getObject"]>((key, max) => fake.store.getObject(key, max));
    const h = harness({ fake, store: { ...fake.store, getObject } });
    const first = await h.service.mint();
    const second = await h.service.mint();
    expect(second.id).not.toBe(first.id);
    expect(h.service.status().pending?.id).toBe(second.id);
    await putOffer(fake, linkOf(first.link), JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await tick();
    // getObject is called synchronously at the start of a tick, so this cannot pass by racing WebCrypto.
    expect(getObject).toHaveBeenCalledWith(`calls/${second.id}/offer`, MAX_OFFER_BYTES);
    expect(getObject).not.toHaveBeenCalledWith(`calls/${first.id}/offer`, MAX_OFFER_BYTES);
    h.service.stop();
  });

  it("notifies and clears the pending link when a re-mint fails (regression: UI kept a dead link)", async () => {
    const fake = fakeStore();
    let failPut = false;
    const putObject = vi.fn<MailboxStore["putObject"]>((key, body, contentType) =>
      failPut ? Promise.reject(new Error("S3 down")) : fake.store.putObject(key, body, contentType),
    );
    const h = harness({ fake, store: { ...fake.store, putObject } });
    await h.service.mint();
    h.onChanged.mockClear();
    failPut = true;
    await expect(h.service.mint()).rejects.toThrow("S3 down");
    expect(h.onChanged).toHaveBeenCalled();
    expect(h.service.status().pending).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("MailboxService polling", () => {
  it("answers a sealed offer with a sealed SDP answer and marks the remote call live", async () => {
    const h = harness();
    const minted = await h.service.mint();
    const link = linkOf(minted.link);
    await putOffer(h.fake, link, JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    const answerKey = `calls/${link.id}/answer`;
    await vi.waitFor(() => {
      expect(h.fake.objects.has(answerKey)).toBe(true);
    });
    expect(h.answerOffer).toHaveBeenCalledWith("v=0\r\n", "client-1");
    const body = h.fake.objects.get(answerKey);
    if (!body) throw new Error("no answer");
    expect(JSON.parse(await open(link.key, answerAad(link.id), body))).toEqual({ sdp: "answer" });
    expect(h.service.status()).toEqual({ pending: null, remoteLive: true });
    expect(h.abortCall).not.toHaveBeenCalled();
    h.service.noteCallEnded();
    expect(h.service.status().remoteLive).toBe(false);
  });

  it("ends the call it just opened when uploading the answer fails (regression: orphaned live call)", async () => {
    const fake = fakeStore();
    const putObject = vi.fn<MailboxStore["putObject"]>((key, body, contentType) =>
      key.endsWith("/answer") ? Promise.reject(new Error("S3 down")) : fake.store.putObject(key, body, contentType),
    );
    const h = harness({ fake, store: { ...fake.store, putObject } });
    const link = linkOf((await h.service.mint()).link);
    await putOffer(fake, link, JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.abortCall).toHaveBeenCalledOnce();
    });
    expect(h.answerOffer).toHaveBeenCalledOnce();
    expect(h.service.status()).toEqual({ pending: null, remoteLive: false });
    expect(h.logs.some((l) => l.level === "error" && l.message.includes("S3 down"))).toBe(true);
  });

  it("logs rather than throws when aborting the orphaned call also fails", async () => {
    const fake = fakeStore();
    const putObject = vi.fn<MailboxStore["putObject"]>((key, body, contentType) =>
      key.endsWith("/answer") ? Promise.reject(new Error("S3 down")) : fake.store.putObject(key, body, contentType),
    );
    const h = harness({ fake, store: { ...fake.store, putObject } });
    h.abortCall.mockImplementation(() => Promise.reject(new Error("close failed")));
    const link = linkOf((await h.service.mint()).link);
    await putOffer(fake, link, JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.logs.some((l) => l.level === "error" && l.message.includes("close failed"))).toBe(true);
    });
    expect(h.abortCall).toHaveBeenCalledOnce();
    expect(h.service.status().remoteLive).toBe(false);
  });

  it("does not abort anything when opening the session itself fails", async () => {
    const h = harness();
    h.answerOffer.mockImplementation(() => Promise.reject(new Error("OpenAI 500")));
    const link = linkOf((await h.service.mint()).link);
    await putOffer(h.fake, link, JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.logs.some((l) => l.level === "error" && l.message.includes("OpenAI 500"))).toBe(true);
    });
    expect(h.abortCall).not.toHaveBeenCalled();
    expect(h.service.status()).toEqual({ pending: null, remoteLive: false });
  });

  it("keeps polling past a garbage offer and answers the valid one that replaces it", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint()).link);
    h.fake.objects.set(`calls/${link.id}/offer`, new TextEncoder().encode("not sealed at all, just garbage"));
    await tick();
    await vi.waitFor(() => {
      expect(h.logs.some((l) => l.level === "warn")).toBe(true);
    });
    expect(h.answerOffer).not.toHaveBeenCalled();
    await putOffer(h.fake, link, JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.fake.objects.has(`calls/${link.id}/answer`)).toBe(true);
    });
    expect(h.answerOffer).toHaveBeenCalledOnce();
  });

  it("keeps polling past a sealed offer that fails the offer schema", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint()).link);
    await putOffer(h.fake, link, JSON.stringify({ sdp: "" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.logs.some((l) => l.level === "warn")).toBe(true);
    });
    await putOffer(h.fake, link, JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.answerOffer).toHaveBeenCalledOnce();
    });
  });

  it("ignores a second offer after answering", async () => {
    const fake = fakeStore();
    const getObject = vi.fn<MailboxStore["getObject"]>((key, max) => fake.store.getObject(key, max));
    const h = harness({ fake, store: { ...fake.store, getObject } });
    const link = linkOf((await h.service.mint()).link);
    await putOffer(fake, link, JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(fake.objects.has(`calls/${link.id}/answer`)).toBe(true);
    });
    const reads = getObject.mock.calls.length;
    await putOffer(fake, link, JSON.stringify({ sdp: "v=1\r\n", clientId: "client-2" }));
    await tick();
    await tick();
    // No further synchronous reads: the poll stopped, so the second offer can never be opened.
    expect(getObject).toHaveBeenCalledTimes(reads);
    expect(h.answerOffer).toHaveBeenCalledOnce();
  });

  it("hands a live laptop call over before answering the phone's offer", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint()).link);
    h.call.live = "laptop";
    await putOffer(h.fake, link, JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    const answerKey = `calls/${link.id}/answer`;
    await vi.waitFor(() => {
      expect(h.fake.objects.has(answerKey)).toBe(true);
    });
    expect(h.handOver).toHaveBeenCalledOnce();
    expect(h.handOver.mock.invocationCallOrder[0]).toBeLessThan(h.answerOffer.mock.invocationCallOrder[0] ?? 0);
    const body = h.fake.objects.get(answerKey);
    if (!body) throw new Error("no answer");
    expect(JSON.parse(await open(link.key, answerAad(link.id), body))).toEqual({ sdp: "answer" });
    expect(h.service.status()).toEqual({ pending: null, remoteLive: true });
    h.service.noteCallEnded();
  });

  it("answers busy when another phone took the call before the offer arrived", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint()).link);
    h.call.live = "phone";
    await putOffer(h.fake, link, JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    const answerKey = `calls/${link.id}/answer`;
    await vi.waitFor(() => {
      expect(h.fake.objects.has(answerKey)).toBe(true);
    });
    const body = h.fake.objects.get(answerKey);
    if (!body) throw new Error("no answer");
    expect(JSON.parse(await open(link.key, answerAad(link.id), body))).toEqual({ error: "busy" });
    expect(h.answerOffer).not.toHaveBeenCalled();
    expect(h.handOver).not.toHaveBeenCalled();
    expect(h.service.status()).toEqual({ pending: null, remoteLive: false });
  });

  it("logs a read error once and keeps polling", async () => {
    const fake = fakeStore();
    let failing = true;
    const getObject = vi.fn<MailboxStore["getObject"]>((key) =>
      failing ? Promise.reject(new Error("AccessDenied")) : fake.store.getObject(key, MAX_OFFER_BYTES),
    );
    const h = harness({ fake, store: { ...fake.store, getObject } });
    const link = linkOf((await h.service.mint()).link);
    await tick();
    await tick();
    await tick();
    expect(getObject).toHaveBeenCalledTimes(3);
    expect(h.logs.filter((l) => l.level === "warn" && l.message.includes("AccessDenied"))).toHaveLength(1);
    failing = false;
    await putOffer(fake, link, JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.answerOffer).toHaveBeenCalledOnce();
    });
  });

  it("reads the offer with a cap of 64 KiB", async () => {
    expect(MAX_OFFER_BYTES).toBe(65_536);
    const fake = fakeStore();
    const getObject = vi.fn<MailboxStore["getObject"]>((key, max) => fake.store.getObject(key, max));
    const h = harness({ fake, store: { ...fake.store, getObject } });
    const minted = await h.service.mint();
    await tick();
    expect(getObject).toHaveBeenCalledWith(`calls/${minted.id}/offer`, 65_536);
    h.service.stop();
  });

  // Regression: a leaked offer PUT URL let anyone park a huge object that the laptop downloaded in
  // full on every poll. An over-size object is an unusable offer: warned once, never opened.
  it("treats an oversized offer object as unusable and keeps polling for a valid one", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint()).link);
    h.fake.objects.set(`calls/${link.id}/offer`, new Uint8Array(MAX_OFFER_BYTES + 1));
    await tick();
    await tick();
    await tick();
    const warnings = h.logs.filter((l) => l.level === "warn" && l.message.includes("larger than 65536 bytes"));
    expect(warnings).toHaveLength(1);
    expect(h.answerOffer).not.toHaveBeenCalled();
    expect(h.service.status().pending?.id).toBe(link.id);
    await putOffer(h.fake, link, JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.answerOffer).toHaveBeenCalledOnce();
    });
  });

  // Regression: the poll stopped at exactly the TTL, so an offer PUT in the URLs' last second was
  // never read and the phone waited a minute for "did not answer".
  it("still reads an offer uploaded in the last second before expiry", async () => {
    // Every read takes 100 ms, as a real GET does, so the last in-TTL tick is still reading when
    // the URLs expire; the expiry must not discard it.
    const fake = fakeStore();
    const getObject = vi.fn<MailboxStore["getObject"]>(async (key, max) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return fake.store.getObject(key, max);
    });
    const h = harness({ fake, store: { ...fake.store, getObject } });
    const link = linkOf((await h.service.mint()).link);
    await vi.advanceTimersByTimeAsync(MAILBOX_URL_TTL_MS - 500);
    await putOffer(fake, link, JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await vi.advanceTimersByTimeAsync(500 + OFFER_POLL_MS);
    await vi.waitFor(() => {
      expect(h.answerOffer).toHaveBeenCalledOnce();
    });
  });

  it("keeps polling one interval past expiry, then stops when no offer arrived", async () => {
    const getObject = vi.fn<MailboxStore["getObject"]>(() => Promise.resolve(null));
    const fake = fakeStore();
    const h = harness({ fake, store: { ...fake.store, getObject } });
    await h.service.mint();
    await vi.advanceTimersByTimeAsync(MAILBOX_URL_TTL_MS);
    expect(h.service.status().pending).not.toBeNull();
    await vi.advanceTimersByTimeAsync(OFFER_POLL_MS);
    expect(h.service.status().pending).toBeNull();
    const calls = getObject.mock.calls.length;
    await tick();
    expect(getObject).toHaveBeenCalledTimes(calls);
    expect(vi.getTimerCount()).toBe(0);
  });
});
