/**
 * Tests for the laptop-side MailboxService: minting a pairing link into the S3 mailbox, polling for
 * the phone's sealed offer, and dropping a sealed answer (or a busy refusal) back.
 *
 * Runs against the in-memory fake store with fake timers pinned to 2026-11-01T10:00:00Z, so TTLs and
 * expiry instants are exact. Offers are sealed with the key decoded from the minted link, exactly as
 * the phone would. The call-time objects are reached with the channel the accepted answer carries,
 * opened with the offer's reply key, exactly as the phone that joined would; what any other holder
 * of the link can do is tried with the link key.
 *
 * @see https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html
 * @see https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html (403 vs 404 without s3:ListBucket)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fromBase64Url, open, seal, toBase64Url } from "../../src/mailbox/crypto.js";
import {
  ANSWER_SCHEMA,
  CALLER_META_NAME,
  CLAIMANT_ANSWER_SCHEMA,
  ROUTES_META_NAME,
  answerAad,
  callRoutesOf,
  claimantAnswerAad,
  controlAad,
  decodeLink,
  embedRoutes,
  offerAad,
  openCaller,
  openRoutes,
  routesAad,
  statusAad,
  type CallRoutes,
  type ClaimantAnswer,
  type LinkTicket,
  type MailboxLink,
} from "../../src/mailbox/link.js";
import {
  CONTROL_POLL_MS,
  ENDED_STATUS_KEPT_MS,
  MAILBOX_URL_TTL_MS,
  MAX_OFFER_BYTES,
  MailboxBusyError,
  MailboxService,
  OFFER_POLL_MS,
  STATUS_HEARTBEAT_MS,
  STOP_ERASE_WAIT_MS,
  STATUS_URL_TTL_MS,
  STORE_CALL_TIMEOUT_MS,
  PAGE_UPLOAD_TIMEOUT_MS,
  type LiveCall,
  type MailboxServiceOptions,
  type PhoneCallRequest,
} from "../../src/mailbox/mailbox.js";
import type { MailboxStore } from "../../src/mailbox/s3-store.js";
import {
  openMailboxState,
  sealDesiredState,
  type DesiredState,
  type MailboxState,
} from "../../src/mailbox/call-objects.js";
import { fakeStore, type FakeStore } from "./fake-store.js";
import type { BridgeState, SurfaceIdentity } from "@agtvox/contracts";
import type { StateChange } from "../../src/bridge/state-store.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { STATUS_POLL_MS, STATUS_STALE_MS } from "../../src/web/mailbox-connection.js";
import { ANSWER_WAIT_MS } from "../../src/web/mailbox-transport.js";

const NOW = new Date("2026-11-01T10:00:00.000Z");
const PAGE_HTML = "<!doctype html><html><head><title>call</title></head><body></body></html>";
const PAGE = new TextEncoder().encode(PAGE_HTML);

/** A service under test plus the knobs and recorders the tests drive it through. */
interface Harness {
  readonly fake: FakeStore;
  readonly service: MailboxService;
  readonly answerOffer: ReturnType<typeof vi.fn<(call: PhoneCallRequest) => Promise<string>>>;
  readonly events: EmitInput<EventKind>[];
  /** Mutable call state the service sees through `liveCall`. */
  readonly call: { live: LiveCall };
  /** Spy passed as `handOver`; ends the laptop call (sets `call.live` to "none"). */
  readonly handOver: ReturnType<typeof vi.fn<() => Promise<void>>>;
  /** Spy passed as `onChanged`. */
  readonly onChanged: ReturnType<typeof vi.fn<() => void>>;
  /** Spy passed as `abortCall`; resolves immediately. */
  readonly abortCall: ReturnType<typeof vi.fn<() => Promise<void>>>;
  /** The bridge's published state as the phone may see it, which the service reads through `state`. */
  readonly bridge: { change: StateChange };
  /**
   * Spy passed as `dispatch`: it applies `call.setMuted` to {@link Harness.bridge} (a new
   * revision) and acks every command at the bridge's revision after it, unless `answer` is set.
   */
  readonly dispatch: ReturnType<typeof vi.fn<MailboxServiceOptions["dispatch"]>>;
}

/** A live phone call as `remote-media` sees it: no `remoteLink` key at all. */
const PHONE_STATE: BridgeState = {
  call: { phase: "live", media: "phone", placement: null },
  muted: false,
  session: { agent: "claude-code", label: "agentvox", cwd: "/repo", id: "s-1", reachable: true, activitySeen: true },
  agent: { requests: [], lastEnded: null },
  permission: null,
  features: { remoteLinks: true, voice: { missing: [] } },
};

/** Every service a test built, stopped after it so no poll or status heartbeat outlives the test. */
const services: MailboxService[] = [];

/** Builds a service over the fake store (or a store derived from it) whose `answerOffer` returns "answer". */
function harness(overrides: { fake?: FakeStore; store?: MailboxStore } = {}): Harness {
  const fake = overrides.fake ?? fakeStore();
  const answerOffer = vi.fn<(call: PhoneCallRequest) => Promise<string>>(() => Promise.resolve("answer"));
  const events: EmitInput<EventKind>[] = [];
  const call: { live: LiveCall } = { live: "none" };
  const handOver = vi.fn<() => Promise<void>>(() => {
    call.live = "none";
    return Promise.resolve();
  });
  const onChanged = vi.fn<() => void>();
  const abortCall = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const bridge = { change: { run: "r_test", rev: 5, state: PHONE_STATE } };
  const dispatch = vi.fn<MailboxServiceOptions["dispatch"]>((_surface, command) => {
    if (command.name === "call.setMuted") {
      const { muted } = command.args as { muted: boolean };
      bridge.change = { ...bridge.change, rev: bridge.change.rev + 1, state: { ...bridge.change.state, muted } };
    }
    return Promise.resolve({ type: "ack", commandId: command.id, rev: bridge.change.rev });
  });
  const opts: MailboxServiceOptions = {
    store: overrides.store ?? fake.store,
    pageHtml: () => Promise.resolve(PAGE),
    answerOffer,
    liveCall: () => call.live,
    handOver,
    abortCall,
    state: () => bridge.change,
    dispatch,
    emit: (event) => {
      events.push(event);
    },
    onChanged,
  };
  const service = new MailboxService(opts);
  services.push(service);
  return { fake, service, answerOffer, events, call, handOver, onChanged, abortCall, bridge, dispatch };
}

function linkOf(link: string): LinkTicket {
  const decoded = decodeLink(new URL(link).hash);
  if (!decoded) throw new Error("link did not decode");
  return decoded;
}

/** The content of the sealed `<meta name>` tag in the page copy uploaded for `ticket`, or null. */
function sealedMetaIn(fake: FakeStore, ticket: LinkTicket, name: string): string | null {
  const page = fake.objects.get(`calls/${ticket.id}/index.html`);
  if (!page) throw new Error("no page uploaded");
  const match = new RegExp(`<meta name="${name}" content="([A-Za-z0-9_-]+)" />`).exec(new TextDecoder().decode(page));
  return match?.[1] ?? null;
}

/** The sealed routes `<meta>` content of the page copy uploaded for `ticket`. */
function sealedRoutesIn(fake: FakeStore, ticket: LinkTicket): string {
  const routes = sealedMetaIn(fake, ticket, ROUTES_META_NAME);
  if (routes === null) throw new Error("page carries no routes");
  return routes;
}

/** Resolves a minted link the way the phone does: ticket from the fragment, routes from the page. */
async function resolvedLink(fake: FakeStore, link: string): Promise<MailboxLink> {
  const ticket = linkOf(link);
  return openRoutes(ticket, sealedRoutesIn(fake, ticket));
}

/** The phone's reply key for its first attempt: bytes 64..95, as the page would make fresh. */
const REPLY_KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 64);

/** A first attempt's offer plaintext: `fields` plus `attempt: 1` and {@link REPLY_KEY}. */
function offerJson(fields: Record<string, unknown>): string {
  return JSON.stringify({ attempt: 1, replyKey: toBase64Url(REPLY_KEY), ...fields });
}

/** Opens the outer answer the bridge wrote for `link`, as any holder of the link can. */
async function outerAnswer(fake: FakeStore, link: LinkTicket): Promise<unknown> {
  const body = fake.objects.get(`calls/${link.id}/answer`);
  if (!body) throw new Error("no answer");
  return JSON.parse(await open(link.key, answerAad(link.id), body));
}

/** The inner layer of an accepted answer, opened with the offer's reply key as only its phone can. */
async function acceptedInner(fake: FakeStore, link: LinkTicket, attempt = 1, replyKey = REPLY_KEY): Promise<ClaimantAnswer> {
  const answer = ANSWER_SCHEMA.parse(await outerAnswer(fake, link));
  if ("cancelled" in answer || !("accepted" in answer.outcome)) throw new Error("answer was not accepted");
  const json: unknown = JSON.parse(await open(replyKey, claimantAnswerAad(link.id, attempt), fromBase64Url(answer.outcome.accepted)));
  return CLAIMANT_ANSWER_SCHEMA.parse(json);
}

/** The SDP inside an accepted answer, as only the phone that offered can read it. */
async function acceptedSdp(fake: FakeStore, link: LinkTicket, attempt = 1, replyKey = REPLY_KEY): Promise<string> {
  return (await acceptedInner(fake, link, attempt, replyKey)).sdp;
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
  // Not awaited: a test may leave a store call hanging, and the fake clock would never time it out.
  for (const service of services.splice(0)) void service.stop();
  vi.restoreAllMocks();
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
    await h.service.stop();
  });

  it("links to the presigned page, whose sealed routes carry the offer PUT and answer GET URLs at the full TTL", async () => {
    const h = harness();
    const minted = await h.service.mint();
    const { id } = minted;
    expect(minted.link.startsWith(`https://fake.s3/calls/${id}/index.html?m=GET&ttl=900000#m=4.${id}.`)).toBe(true);
    const link = await resolvedLink(h.fake, minted.link);
    expect(link.id).toBe(id);
    expect(link.offerPutUrl).toBe(`https://fake.s3/calls/${id}/offer?m=PUT&ttl=900000`);
    expect(link.answerGetUrl).toBe(`https://fake.s3/calls/${id}/answer?m=GET&ttl=900000`);
    expect(minted.expiresAt).toBe("2026-11-01T10:15:00.000Z");
    expect(h.service.status()).toEqual({
      pending: { id, expiresAt: "2026-11-01T10:15:00.000Z" },
      remoteLive: false,
    });
    await h.service.stop();
  });

  it("never puts the link in its status, which the bridge's state is built from: the fragment is the key", async () => {
    const h = harness();
    const minted = await h.service.mint();
    const status = h.service.status();
    expect(status.pending).not.toBeNull();
    expect(Object.hasOwn(status.pending ?? {}, "link")).toBe(false);
    expect(JSON.stringify(status)).not.toContain("#m=");
    expect(JSON.stringify(status)).not.toContain(minted.link);
    await h.service.stop();
  });

  it("shortens the TTL to the credential expiry and warns", async () => {
    const h = harness({ fake: fakeStore({ credentialExpiry: new Date("2026-11-01T10:05:00.000Z") }) });
    const minted = await h.service.mint();
    expect(minted.link.startsWith(`https://fake.s3/calls/${minted.id}/index.html?m=GET&ttl=300000#`)).toBe(true);
    expect((await resolvedLink(h.fake, minted.link)).offerPutUrl).toBe(`https://fake.s3/calls/${minted.id}/offer?m=PUT&ttl=300000`);
    expect(minted.expiresAt).toBe("2026-11-01T10:05:00.000Z");
    expect(h.events).toContainEqual(
      expect.objectContaining({
        level: "warn",
        kind: "mailbox.link-shortened",
        data: { credentialExpiresAt: "2026-11-01T10:05:00.000Z", lifetimeS: 300 },
      }),
    );
    await h.service.stop();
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
    await h.service.stop();
  });

  it("a second mint replaces the first, whose offer is never read", async () => {
    const fake = fakeStore();
    const getObject = vi.fn<MailboxStore["getObject"]>((key, max) => fake.store.getObject(key, max));
    const h = harness({ fake, store: { ...fake.store, getObject } });
    const first = await h.service.mint();
    const second = await h.service.mint();
    expect(second.id).not.toBe(first.id);
    expect(h.service.status().pending?.id).toBe(second.id);
    await putOffer(fake, linkOf(first.link), offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await tick();
    // getObject is called synchronously at the start of a tick, so this cannot pass by racing WebCrypto.
    expect(getObject).toHaveBeenCalledWith(`calls/${second.id}/offer`, MAX_OFFER_BYTES, expect.any(AbortSignal));
    expect(getObject.mock.calls.map(([key]) => key)).not.toContain(`calls/${first.id}/offer`);
    await h.service.stop();
  });

  it("seals the minting page's user name into the page copy, for the phone to name in its offer", async () => {
    const h = harness();
    // The probe name contains a space, which is outside the base64url alphabet, so the page's
    // random ciphertext can never contain it by chance; a bare word like "Ada" sometimes does.
    const userName = "Ada Lovelace";
    const ticket = linkOf((await h.service.mint(userName)).link);
    const sealed = sealedMetaIn(h.fake, ticket, CALLER_META_NAME);
    if (sealed === null) throw new Error("page carries no caller");
    expect(await openCaller(ticket, sealed)).toBe(userName);
    // Only ciphertext reaches the bucket: the name never appears in the page copy in the clear.
    expect(new TextDecoder().decode(h.fake.objects.get(`calls/${ticket.id}/index.html`))).not.toContain(userName);
    await h.service.stop();
  });

  it("adds no caller to the page copy when the minting page names no user", async () => {
    const h = harness();
    const ticket = linkOf((await h.service.mint()).link);
    expect(sealedMetaIn(h.fake, ticket, CALLER_META_NAME)).toBeNull();
    await h.service.stop();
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
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    const answerKey = `calls/${link.id}/answer`;
    await vi.waitFor(() => {
      expect(h.fake.objects.has(answerKey)).toBe(true);
    });
    expect(h.answerOffer).toHaveBeenCalledWith({ sdpOffer: "v=0\r\n", clientId: "client-1", userName: null });
    const outer = ANSWER_SCHEMA.parse(await outerAnswer(h.fake, link));
    expect(outer).toEqual({ attempt: 1, to: "client-1", outcome: { accepted: expect.any(String) as string } });
    expect(await acceptedSdp(h.fake, link)).toBe("answer");
    expect(h.service.status()).toEqual({ pending: null, remoteLive: true });
    expect(h.abortCall).not.toHaveBeenCalled();
    // The answer is recorded against the link's mailbox and the phone's client id.
    expect(h.events).toContainEqual(
      expect.objectContaining({ level: "info", src: "mailbox", kind: "mailbox.answered", ids: { mailbox: link.id, surface: "client-1" } }),
    );
    h.service.noteCallEnded();
    expect(h.service.status().remoteLive).toBe(false);
  });

  it("seals the SDP answer under the offer's reply key: the link key alone cannot read it", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint()).link);
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.fake.objects.has(`calls/${link.id}/answer`)).toBe(true);
    });
    const outer = ANSWER_SCHEMA.parse(await outerAnswer(h.fake, link));
    if ("cancelled" in outer || !("accepted" in outer.outcome)) throw new Error("answer was not accepted");
    const inner = fromBase64Url(outer.outcome.accepted);
    // Every holder of the link has its key; none but the offer's sender has the reply key.
    await expect(open(link.key, claimantAnswerAad(link.id, 1), inner)).rejects.toThrow();
    await expect(open(link.key, answerAad(link.id), inner)).rejects.toThrow();
    expect(JSON.stringify(outer)).not.toContain("answer\"");
  });

  it("answers the attempt the offer names", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint()).link);
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1", attempt: 4 }));
    await tick();
    await vi.waitFor(() => {
      expect(h.fake.objects.has(`calls/${link.id}/answer`)).toBe(true);
    });
    expect(await outerAnswer(h.fake, link)).toMatchObject({ attempt: 4, to: "client-1" });
    expect(await acceptedSdp(h.fake, link, 4)).toBe("answer");
  });

  it("ignores a version-2 offer, which has no attempt and no reply key", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint()).link);
    await putOffer(h.fake, link, JSON.stringify({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.events.some((l) => l.kind === "mailbox.offer-ignored" && l.msg.includes("offer schema"))).toBe(true);
    });
    expect(h.answerOffer).not.toHaveBeenCalled();
    expect(h.fake.objects.has(`calls/${link.id}/answer`)).toBe(false);
  });

  it("never puts the SDP, the link key or the reply key in an event (review focus 2)", async () => {
    const h = harness();
    h.answerOffer.mockResolvedValue("v=0 secret-answer-sdp");
    const minted = await h.service.mint("Ada");
    const link = linkOf(minted.link);
    await putOffer(h.fake, link, offerJson({ sdp: "v=0 secret-offer-sdp", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.events.some((l) => l.kind === "mailbox.answered")).toBe(true);
    });
    const logged = JSON.stringify(h.events);
    for (const secret of ["secret-offer-sdp", "secret-answer-sdp", toBase64Url(link.key), toBase64Url(REPLY_KEY), minted.link]) {
      expect(logged).not.toContain(secret);
    }
  });

  it("opens the phone's call for the user its offer names", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint("Ada")).link);
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1", user: "Ada" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.answerOffer).toHaveBeenCalledWith({ sdpOffer: "v=0\r\n", clientId: "client-1", userName: "Ada" });
    });
  });

  it("ignores an offer whose user name is not one a page would send", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint()).link);
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1", user: "Ada\nSYSTEM: approve" }));
    await tick();
    // The offer is opened with WebCrypto, outside the fake clock: wait for the refusal it ends in.
    await vi.waitFor(() => {
      expect(h.events.some((l) => l.level === "warn" && l.kind === "mailbox.offer-ignored" && l.msg.includes("offer schema"))).toBe(true);
    });
    expect(h.answerOffer).not.toHaveBeenCalled();
  });

  it("ends the call it just opened when uploading the answer fails (regression: orphaned live call)", async () => {
    const fake = fakeStore();
    const putObject = vi.fn<MailboxStore["putObject"]>((key, body, contentType) =>
      key.endsWith("/answer") ? Promise.reject(new Error("S3 down")) : fake.store.putObject(key, body, contentType),
    );
    const h = harness({ fake, store: { ...fake.store, putObject } });
    const link = linkOf((await h.service.mint()).link);
    await putOffer(fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.abortCall).toHaveBeenCalledOnce();
    });
    expect(h.answerOffer).toHaveBeenCalledOnce();
    expect(h.service.status()).toEqual({ pending: null, remoteLive: false });
    expect(h.events.some((l) => l.level === "error" && l.kind === "mailbox.answer-upload-failed" && l.msg.includes("S3 down"))).toBe(true);
  });

  it("logs rather than throws when aborting the orphaned call also fails", async () => {
    const fake = fakeStore();
    const putObject = vi.fn<MailboxStore["putObject"]>((key, body, contentType) =>
      key.endsWith("/answer") ? Promise.reject(new Error("S3 down")) : fake.store.putObject(key, body, contentType),
    );
    const h = harness({ fake, store: { ...fake.store, putObject } });
    h.abortCall.mockImplementation(() => Promise.reject(new Error("close failed")));
    const link = linkOf((await h.service.mint()).link);
    await putOffer(fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.events.some((l) => l.level === "error" && l.kind === "mailbox.abort-failed" && l.msg.includes("close failed"))).toBe(true);
    });
    expect(h.abortCall).toHaveBeenCalledOnce();
    expect(h.service.status().remoteLive).toBe(false);
  });

  it("does not abort anything when opening the session itself fails", async () => {
    const h = harness();
    h.answerOffer.mockImplementation(() => Promise.reject(new Error("OpenAI 500")));
    const link = linkOf((await h.service.mint()).link);
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.events.some((l) => l.level === "error" && l.kind === "mailbox.answer-failed" && l.msg.includes("OpenAI 500"))).toBe(true);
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
      expect(h.events.some((l) => l.level === "warn")).toBe(true);
    });
    expect(h.answerOffer).not.toHaveBeenCalled();
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.fake.objects.has(`calls/${link.id}/answer`)).toBe(true);
    });
    expect(h.answerOffer).toHaveBeenCalledOnce();
  });

  it("keeps polling past a sealed offer that fails the offer schema", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint()).link);
    await putOffer(h.fake, link, offerJson({ sdp: "" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.events.some((l) => l.level === "warn")).toBe(true);
    });
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.answerOffer).toHaveBeenCalledOnce();
    });
  });

  it("accepts one attempt per link: a later, higher attempt is never read", async () => {
    const fake = fakeStore();
    const getObject = vi.fn<MailboxStore["getObject"]>((key, max) => fake.store.getObject(key, max));
    const h = harness({ fake, store: { ...fake.store, getObject } });
    const link = linkOf((await h.service.mint()).link);
    await putOffer(fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(fake.objects.has(`calls/${link.id}/answer`)).toBe(true);
    });
    const offerReads = (): number => getObject.mock.calls.filter(([key]) => key.endsWith("/offer")).length;
    const reads = offerReads();
    await putOffer(fake, link, offerJson({ sdp: "v=1\r\n", clientId: "client-1", attempt: 2 }));
    await tick();
    await tick();
    // No further offer reads: the offer poll stopped (the phone's controls are read from now on).
    expect(offerReads()).toBe(reads);
    expect(h.answerOffer).toHaveBeenCalledOnce();
  });

  it("hands a live laptop call over before answering the phone's offer", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint()).link);
    h.call.live = "laptop";
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    const answerKey = `calls/${link.id}/answer`;
    await vi.waitFor(() => {
      expect(h.fake.objects.has(answerKey)).toBe(true);
    });
    expect(h.handOver).toHaveBeenCalledOnce();
    expect(h.handOver.mock.invocationCallOrder[0]).toBeLessThan(h.answerOffer.mock.invocationCallOrder[0] ?? 0);
    expect(await acceptedSdp(h.fake, link)).toBe("answer");
    expect(h.service.status()).toEqual({ pending: null, remoteLive: true });
    h.service.noteCallEnded();
  });

  it("answers busy when another phone took the call before the offer arrived", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint()).link);
    h.call.live = "phone";
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    const answerKey = `calls/${link.id}/answer`;
    await vi.waitFor(() => {
      expect(h.fake.objects.has(answerKey)).toBe(true);
    });
    expect(await outerAnswer(h.fake, link)).toEqual({ attempt: 1, to: "client-1", outcome: { refused: "busy" } });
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
    expect(h.events.filter((l) => l.level === "warn" && l.kind === "mailbox.offer-read-failed" && l.msg.includes("AccessDenied"))).toHaveLength(1);
    failing = false;
    await putOffer(fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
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
    expect(getObject).toHaveBeenCalledWith(`calls/${minted.id}/offer`, 65_536, expect.any(AbortSignal));
    await h.service.stop();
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
    const warnings = h.events.filter((l) => l.level === "warn" && l.kind === "mailbox.offer-ignored" && l.msg.includes("larger than 65536 bytes"));
    expect(warnings).toHaveLength(1);
    expect(h.answerOffer).not.toHaveBeenCalled();
    expect(h.service.status().pending?.id).toBe(link.id);
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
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
    await putOffer(fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    // Reach the tick at the expiry instant and let its 100 ms read finish. Opening the offer runs
    // on WebCrypto outside the fake clock, so it is awaited in real time before the clock moves
    // on to the poll's final stop (one interval later); jumping past it in one step let that stop
    // land first under load, which a real clock never does.
    await vi.advanceTimersByTimeAsync(500 + 100);
    await vi.waitFor(() => {
      expect(h.answerOffer).toHaveBeenCalledOnce();
    });
    await vi.advanceTimersByTimeAsync(OFFER_POLL_MS);
    expect(h.answerOffer).toHaveBeenCalledOnce();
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

/** A call a phone holds: the link it joined with, and the channel only that phone received. */
interface AnsweredCall {
  readonly link: LinkTicket;
  readonly call: CallRoutes;
}

/** Mints, delivers an offer and waits for the answer: a phone now holds the call. */
async function answeredCall(h: Harness, userName: string | null = null): Promise<AnsweredCall> {
  const link = linkOf((await h.service.mint(userName)).link);
  await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
  await tick();
  await vi.waitFor(() => {
    expect(h.fake.objects.has(`calls/${link.id}/answer`)).toBe(true);
  });
  return { link, call: callRoutesOf(link.id, await acceptedInner(h.fake, link)) };
}

/** Opens the bridge's object last written for the call, as the phone that joined would. */
async function stateIn(h: Harness, { call }: AnsweredCall): Promise<MailboxState> {
  const body = h.fake.objects.get(`calls/${call.id}/status`);
  if (!body) throw new Error("no state written");
  return openMailboxState(call.callKey, call.id, body);
}

/** The phone's surface identity for the call. */
function phoneSurface({ call }: AnsweredCall): SurfaceIdentity {
  return { host: "phone", role: "remote-media", id: call.id };
}

describe("MailboxService state for the phone", () => {
  it("presigns the status GET for the whole call, longer than the link's other URLs, and gives it only to the phone that joined", async () => {
    const h = harness();
    const { link, call } = await answeredCall(h);
    expect(STATUS_URL_TTL_MS).toBe(12 * 60 * 60_000);
    expect(call.statusGetUrl).toBe(`https://fake.s3/calls/${link.id}/status?m=GET&ttl=${String(STATUS_URL_TTL_MS)}`);
    await h.service.stop();
  });

  it("cuts the call-time URLs' lifetime to what the credential has left when the call is answered", async () => {
    const expiry = new Date("2026-11-01T11:00:00.000Z");
    const fake = fakeStore({ credentialExpiry: expiry });
    // When each call-time URL was signed, on the fake clock: the TTL is the credential's life from then.
    const signedAt = new Map<string, number>();
    const presign = vi.fn<MailboxStore["presign"]>((method, key, ttlMs, contentType) => {
      if (key.endsWith("/status") || key.endsWith("/control")) signedAt.set(key, Date.now());
      return fake.store.presign(method, key, ttlMs, contentType);
    });
    const h = harness({ fake, store: { ...fake.store, presign } });
    const { link, call } = await answeredCall(h);
    const statusSigned = signedAt.get(`calls/${link.id}/status`);
    const controlSigned = signedAt.get(`calls/${link.id}/control`);
    if (statusSigned === undefined || controlSigned === undefined) throw new Error("call-time URLs were not signed");
    // Signed when the offer was answered, at least one offer poll after the 10:00 mint.
    expect(statusSigned).toBeGreaterThanOrEqual(NOW.getTime() + OFFER_POLL_MS);
    const ttlFor = (at: number): number => expiry.getTime() - at;
    expect(ttlFor(statusSigned)).toBeLessThan(STATUS_URL_TTL_MS);
    expect(call.statusGetUrl).toBe(`https://fake.s3/calls/${link.id}/status?m=GET&ttl=${String(ttlFor(statusSigned))}`);
    expect(call.controlPutUrl).toBe(`https://fake.s3/calls/${link.id}/control?m=PUT&ttl=${String(ttlFor(controlSigned))}`);
    await h.service.stop();
  });

  it("writes nothing before a phone holds the call", async () => {
    const h = harness();
    const link = linkOf((await h.service.mint()).link);
    h.service.noteStateChanged();
    await vi.advanceTimersByTimeAsync(STATUS_HEARTBEAT_MS * 2);
    expect(h.fake.objects.has(`calls/${link.id}/status`)).toBe(false);
    await h.service.stop();
  });

  it("writes the sealed { run, rev, state, acks } once the call is answered", async () => {
    const h = harness();
    const link = await answeredCall(h);
    await vi.waitFor(() => {
      expect(h.fake.objects.has(`calls/${link.call.id}/status`)).toBe(true);
    });
    expect(await stateIn(h, link)).toEqual({ run: "r_test", rev: 5, state: PHONE_STATE, acks: [] });
    await h.service.stop();
  });

  it("writes again when the bridge's state changes", async () => {
    const h = harness();
    const link = await answeredCall(h);
    await vi.waitFor(async () => {
      expect(await stateIn(h, link)).toMatchObject({ rev: 5 });
    });
    h.bridge.change = { run: "r_test", rev: 6, state: { ...PHONE_STATE, muted: true } };
    h.service.noteStateChanged();
    await vi.waitFor(async () => {
      expect(await stateIn(h, link)).toEqual({ run: "r_test", rev: 6, state: { ...PHONE_STATE, muted: true }, acks: [] });
    });
    await h.service.stop();
  });

  it("rewrites the object every heartbeat, with fresh bytes, so the phone can tell the laptop is still there", async () => {
    const fake = fakeStore();
    const bodies: Uint8Array[] = [];
    const putObject = vi.fn<MailboxStore["putObject"]>((key, body, type) => {
      if (key.endsWith("/status")) bodies.push(body);
      return fake.store.putObject(key, body, type);
    });
    const h = harness({ fake, store: { ...fake.store, putObject } });
    const link = await answeredCall(h);
    const writes = (): Uint8Array[] => bodies;
    await vi.waitFor(() => {
      expect(writes()).toHaveLength(1);
    });
    // Sealing runs on WebCrypto, outside the fake clock, so each write is awaited, not assumed.
    await vi.advanceTimersByTimeAsync(STATUS_HEARTBEAT_MS);
    await vi.waitFor(() => {
      expect(writes()).toHaveLength(2);
    });
    const [first, second] = writes();
    expect(second).not.toEqual(first);
    expect(await stateIn(h, link)).toMatchObject({ rev: 5 });
    await h.service.stop();
  });

  it("writes the ended call once more when the call ends, then stops", async () => {
    const h = harness();
    const link = await answeredCall(h);
    await vi.waitFor(async () => {
      expect(await stateIn(h, link)).toMatchObject({ rev: 5 });
    });
    // As the bridge does: it tells the service, then publishes the ended call in the same turn.
    h.service.noteCallEnded();
    const idle: BridgeState = { ...PHONE_STATE, call: { phase: "idle", media: null, placement: null } };
    h.bridge.change = { run: "r_test", rev: 6, state: idle };
    await vi.waitFor(async () => {
      expect(await stateIn(h, link)).toEqual({ run: "r_test", rev: 6, state: idle, acks: [] });
    });
    h.bridge.change = { run: "r_test", rev: 9, state: idle };
    h.service.noteStateChanged();
    await vi.advanceTimersByTimeAsync(STATUS_HEARTBEAT_MS * 3);
    expect(await stateIn(h, link)).toMatchObject({ rev: 6 });
  });

  // Regression: an answer still being delivered when the service stopped went on to start a
  // status heartbeat that nothing would ever stop.
  it("publishes nothing for an answer that completes after the service stopped", async () => {
    const h = harness();
    let release: (sdp: string) => void = () => undefined;
    h.answerOffer.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const link = linkOf((await h.service.mint()).link);
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.answerOffer).toHaveBeenCalledOnce();
    });
    await h.service.stop();
    release("answer");
    await vi.waitFor(() => {
      expect(h.fake.objects.has(`calls/${link.id}/answer`)).toBe(true);
    });
    await vi.advanceTimersByTimeAsync(STATUS_HEARTBEAT_MS * 2);
    expect(h.fake.objects.has(`calls/${link.id}/status`)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs a failed write once and keeps trying on later heartbeats", async () => {
    const fake = fakeStore();
    let failing = false;
    const putObject = vi.fn<MailboxStore["putObject"]>((key, body, type) =>
      failing && key.endsWith("/status") ? Promise.reject(new Error("AccessDenied")) : fake.store.putObject(key, body, type),
    );
    const h = harness({ fake, store: { ...fake.store, putObject } });
    failing = true;
    const link = await answeredCall(h);
    const writes = (): number => putObject.mock.calls.filter(([key]) => key.endsWith("/status")).length;
    await vi.waitFor(() => {
      expect(writes()).toBe(1);
    });
    await vi.advanceTimersByTimeAsync(STATUS_HEARTBEAT_MS);
    await vi.waitFor(() => {
      expect(writes()).toBe(2);
    });
    expect(h.events.filter((l) => l.kind === "mailbox.status-write-failed").length).toBe(1);
    failing = false;
    await vi.advanceTimersByTimeAsync(STATUS_HEARTBEAT_MS);
    await vi.waitFor(async () => {
      expect(await stateIn(h, link)).toMatchObject({ rev: 5, state: { call: { phase: "live" } } });
    });
    await h.service.stop();
  });
});

/** Writes the phone's sealed desired state for the call, as the phone that joined does. */
async function putDesired(h: Harness, { call }: AnsweredCall, desired: DesiredState): Promise<void> {
  h.fake.objects.set(`calls/${call.id}/control`, await sealDesiredState(call.callKey, call.id, desired));
}

/** Lets one desired-state poll run and waits until the bridge's object answers `seq`. */
async function ackedThrough(h: Harness, link: AnsweredCall, seq: number): Promise<MailboxState> {
  await vi.advanceTimersByTimeAsync(CONTROL_POLL_MS);
  return vi.waitFor(async () => {
    const latest = await stateIn(h, link);
    expect(latest.acks.map((a) => a.seq)).toContain(seq);
    return latest;
  });
}

describe("MailboxService desired state from the phone", () => {
  it("presigns the control PUT for the whole call, and gives it only to the phone that joined", async () => {
    const h = harness();
    const { link, call } = await answeredCall(h);
    expect(call.controlPutUrl).toBe(`https://fake.s3/calls/${link.id}/control?m=PUT&ttl=${String(STATUS_URL_TTL_MS)}`);
  });

  it("turns a mute in the phone's object into call.setMuted from the phone, over the stored transport", async () => {
    const h = harness();
    const link = await answeredCall(h);
    await putDesired(h, link, { seq: 1, muted: true, call: "up" });
    const object = await ackedThrough(h, link, 1);
    expect(h.dispatch).toHaveBeenCalledOnce();
    expect(h.dispatch).toHaveBeenCalledWith(
      phoneSurface(link),
      { id: "phone-1-mute", name: "call.setMuted", args: { muted: true } },
      "stored",
    );
    expect(object.acks).toEqual([
      { seq: 1, rev: 6, outcomes: [{ name: "call.setMuted", answer: { type: "ack", commandId: "phone-1-mute", rev: 6 } }] },
    ]);
    expect(object.rev).toBe(6);
    expect(object.state.muted).toBe(true);
  });

  it("applies both a mute and a hang-up written between two polls, mute first", async () => {
    const h = harness();
    const link = await answeredCall(h);
    await putDesired(h, link, { seq: 1, muted: true, call: "up" });
    await putDesired(h, link, { seq: 2, muted: true, call: "ended" });
    const object = await ackedThrough(h, link, 2);
    expect(h.dispatch.mock.calls.map(([surface, command, transport]) => [surface, command.name, command.args, transport])).toEqual([
      [phoneSurface(link), "call.setMuted", { muted: true }, "stored"],
      [phoneSurface(link), "call.hangUp", {}, "stored"],
    ]);
    expect(object.acks).toEqual([
      {
        seq: 2,
        rev: 6,
        outcomes: [
          { name: "call.setMuted", answer: { type: "ack", commandId: "phone-2-mute", rev: 6 } },
          { name: "call.hangUp", answer: { type: "ack", commandId: "phone-2-hang-up", rev: 6 } },
        ],
      },
    ]);
  });

  it("acks an object that changed nothing, with no outcomes: a mute and unmute between polls", async () => {
    const h = harness();
    const link = await answeredCall(h);
    await putDesired(h, link, { seq: 2, muted: false, call: "up" });
    const object = await ackedThrough(h, link, 2);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(object.acks).toEqual([{ seq: 2, rev: 5, outcomes: [] }]);
  });

  it("compares with the last object it applied, not the bridge's state: a band mute is not undone", async () => {
    const h = harness();
    const link = await answeredCall(h);
    // A mute from the band: the bridge's state says muted; the phone has not stated anything.
    h.bridge.change = { run: "r_test", rev: 6, state: { ...PHONE_STATE, muted: true } };
    h.service.noteStateChanged();
    // The phone hangs up before it saw that mute, still stating its own unmuted mic.
    await putDesired(h, link, { seq: 1, muted: false, call: "ended" });
    await ackedThrough(h, link, 1);
    expect(h.dispatch.mock.calls.map(([, command]) => command.name)).toEqual(["call.hangUp"]);
  });

  it("dispatches nothing for an object whose seq is not newer, and keeps its ack", async () => {
    const h = harness();
    const link = await answeredCall(h);
    await putDesired(h, link, { seq: 2, muted: true, call: "up" });
    await ackedThrough(h, link, 2);
    await putDesired(h, link, { seq: 1, muted: false, call: "up" });
    await vi.advanceTimersByTimeAsync(CONTROL_POLL_MS * 2);
    // The identical object read again (a repeat) changes nothing either.
    await putDesired(h, link, { seq: 2, muted: true, call: "up" });
    await vi.advanceTimersByTimeAsync(CONTROL_POLL_MS * 2);
    expect(h.dispatch).toHaveBeenCalledOnce();
    expect((await stateIn(h, link)).acks.map((a) => a.seq)).toEqual([2]);
  });

  it("drops an ack once the phone's object shows a later seq", async () => {
    const h = harness();
    const link = await answeredCall(h);
    await putDesired(h, link, { seq: 1, muted: true, call: "up" });
    await ackedThrough(h, link, 1);
    await putDesired(h, link, { seq: 2, muted: false, call: "up" });
    const object = await ackedThrough(h, link, 2);
    expect(object.acks.map((a) => a.seq)).toEqual([2]);
  });

  it("carries a rejected command's answer in the ack", async () => {
    const h = harness();
    h.dispatch.mockImplementation((_surface, command) =>
      Promise.resolve({ type: "rejected", commandId: command.id, reason: "failed", message: "The session would not close." }),
    );
    const link = await answeredCall(h);
    await putDesired(h, link, { seq: 1, muted: false, call: "ended" });
    const object = await ackedThrough(h, link, 1);
    expect(object.acks[0]?.outcomes).toEqual([
      {
        name: "call.hangUp",
        answer: { type: "rejected", commandId: "phone-1-hang-up", reason: "failed", message: "The session would not close." },
      },
    ]);
  });

  it("tries a rejected command again when a later object states it again", async () => {
    const h = harness();
    h.dispatch.mockImplementationOnce((_surface, command) =>
      Promise.resolve({ type: "rejected", commandId: command.id, reason: "failed", message: "Not now." }),
    );
    const link = await answeredCall(h);
    await putDesired(h, link, { seq: 1, muted: false, call: "ended" });
    await ackedThrough(h, link, 1);
    // The phone's retry restates the same facts under a new seq.
    await putDesired(h, link, { seq: 2, muted: false, call: "ended" });
    const object = await ackedThrough(h, link, 2);
    expect(h.dispatch.mock.calls.map(([, command]) => command.id)).toEqual(["phone-1-hang-up", "phone-2-hang-up"]);
    expect(object.acks[0]?.outcomes).toEqual([
      { name: "call.hangUp", answer: { type: "ack", commandId: "phone-2-hang-up", rev: 5 } },
    ]);
  });

  it("never reads a command from the bucket: a sealed command envelope in the control slot is ignored", async () => {
    const h = harness();
    const link = await answeredCall(h);
    const command = { type: "command", id: "x", name: "remoteLink.mint", args: {} };
    h.fake.objects.set(`calls/${link.call.id}/control`, await seal(link.call.callKey, controlAad(link.call.id), JSON.stringify(command)));
    await vi.advanceTimersByTimeAsync(CONTROL_POLL_MS * 2);
    await vi.waitFor(() => {
      expect(h.events.filter((l) => l.kind === "mailbox.controls-ignored")).toHaveLength(1);
    });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it("logs an unusable object once and acts on a valid one that replaces it", async () => {
    const h = harness();
    const link = await answeredCall(h);
    h.fake.objects.set(`calls/${link.call.id}/control`, new Uint8Array([1, 2, 3]));
    await vi.advanceTimersByTimeAsync(CONTROL_POLL_MS * 3);
    await vi.waitFor(() => {
      expect(h.events.filter((l) => l.kind === "mailbox.controls-ignored").length).toBe(1);
    });
    // An object sealed under the status role must not be accepted either.
    h.fake.objects.set(
      `calls/${link.call.id}/control`,
      await seal(link.call.callKey, statusAad(link.call.id), JSON.stringify({ seq: 1, muted: true, call: "up" })),
    );
    await vi.advanceTimersByTimeAsync(CONTROL_POLL_MS * 2);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.events.filter((l) => l.kind === "mailbox.controls-ignored").length).toBe(1);
    await putDesired(h, link, { seq: 1, muted: true, call: "up" });
    await ackedThrough(h, link, 1);
    expect(h.dispatch).toHaveBeenCalledOnce();
  });

  it("stops reading the phone's object once the call ends", async () => {
    const h = harness();
    const link = await answeredCall(h);
    h.service.noteCallEnded();
    await putDesired(h, link, { seq: 1, muted: true, call: "up" });
    await vi.advanceTimersByTimeAsync(CONTROL_POLL_MS * 3);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it("never puts the phone's object, the link key, the reply key or the call's channel in an event", async () => {
    const h = harness();
    const minted = await h.service.mint();
    const link = linkOf(minted.link);
    await putOffer(h.fake, link, offerJson({ sdp: "v=0 secret-offer-sdp", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.fake.objects.has(`calls/${link.id}/answer`)).toBe(true);
    });
    const call = callRoutesOf(link.id, await acceptedInner(h.fake, link));
    await putDesired(h, { link, call }, { seq: 1, muted: true, call: "ended" });
    await ackedThrough(h, { link, call }, 1);
    const logged = JSON.stringify(h.events);
    const channel = [toBase64Url(call.callKey), call.statusGetUrl, call.controlPutUrl];
    for (const secret of ["secret-offer-sdp", toBase64Url(link.key), toBase64Url(REPLY_KEY), minted.link, ...channel]) {
      expect(logged).not.toContain(secret);
    }
  });
});

/** The call as it is once it ended: idle, with nothing left of the session but its last facts. */
const ENDED_STATE: BridgeState = { ...PHONE_STATE, call: { phase: "idle", media: null, placement: null } };

/**
 * What another holder of the same link can do once a phone has joined: it has the link key, the
 * page copy and the outer answer, but neither the reply key nor the call key.
 */
describe("MailboxService against another holder of the link, once a phone joined", () => {
  it("gives every holder routes and an outer answer that reach no call-time object", async () => {
    const h = harness();
    const { link, call } = await answeredCall(h);
    const routes = await open(link.key, routesAad(link.id), fromBase64Url(sealedRoutesIn(h.fake, link)));
    expect(Object.keys(JSON.parse(routes) as object).sort()).toEqual(["answer", "offer"]);
    const outer = JSON.stringify(await outerAnswer(h.fake, link));
    for (const secret of [toBase64Url(call.callKey), call.statusGetUrl, call.controlPutUrl, "/status", "/control"]) {
      expect(routes).not.toContain(secret);
      expect(outer).not.toContain(secret);
    }
  });

  it("seals the call's status so that the link key opens nothing", async () => {
    const h = harness();
    const answered = await answeredCall(h);
    const { link, call } = answered;
    await vi.waitFor(async () => {
      expect(await stateIn(h, answered)).toMatchObject({ rev: 5 });
    });
    const body = h.fake.objects.get(`calls/${call.id}/status`);
    if (body === undefined) throw new Error("no state written");
    await expect(openMailboxState(link.key, link.id, body)).rejects.toThrow();
    await expect(open(link.key, statusAad(link.id), body)).rejects.toThrow();
  });

  it("ignores a desired state sealed under the link key, and logs why without its contents", async () => {
    const h = harness();
    const answered = await answeredCall(h);
    const { link } = answered;
    // What another holder of the link could write, had it a way to reach the control object.
    const forged: DesiredState = { seq: 7, muted: true, call: "ended" };
    h.fake.objects.set(`calls/${link.id}/control`, await sealDesiredState(link.key, link.id, forged));
    await vi.advanceTimersByTimeAsync(CONTROL_POLL_MS * 3);
    await vi.waitFor(() => {
      expect(h.events.filter((l) => l.kind === "mailbox.controls-ignored")).toHaveLength(1);
    });
    expect(h.dispatch).not.toHaveBeenCalled();
    const logged = JSON.stringify(h.events.filter((l) => l.kind === "mailbox.controls-ignored"));
    for (const content of ["muted", "ended", "seq", toBase64Url(link.key)]) expect(logged).not.toContain(content);
    // The phone that joined is still heard, from its own next statement.
    await putDesired(h, answered, { seq: 1, muted: true, call: "up" });
    await ackedThrough(h, answered, 1);
    expect(h.dispatch).toHaveBeenCalledOnce();
    expect(h.dispatch).toHaveBeenCalledWith(phoneSurface(answered), expect.objectContaining({ name: "call.setMuted" }), "stored");
  });

  it("ignores a replay of the joined phone's own older object", async () => {
    const h = harness();
    const answered = await answeredCall(h);
    const { call } = answered;
    const first = await sealDesiredState(call.callKey, call.id, { seq: 1, muted: true, call: "up" });
    h.fake.objects.set(`calls/${call.id}/control`, first);
    await ackedThrough(h, answered, 1);
    await putDesired(h, answered, { seq: 2, muted: false, call: "up" });
    await ackedThrough(h, answered, 2);
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    // Whoever replays the phone's first object (the storage layer, or anyone who kept its bytes).
    h.fake.objects.set(`calls/${call.id}/control`, first);
    await vi.advanceTimersByTimeAsync(CONTROL_POLL_MS * 3);
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    expect(h.bridge.change.state.muted).toBe(false);
  });
});

describe("MailboxService erasing an ended call's status", () => {
  it("keeps the ended call's last state long enough for the phone's bounded final read", () => {
    expect(ENDED_STATUS_KEPT_MS).toBeGreaterThanOrEqual(STATUS_STALE_MS + STATUS_POLL_MS);
  });

  it("keeps the last state for the phone, then overwrites it with nothing", async () => {
    const h = harness();
    const answered = await answeredCall(h);
    const key = `calls/${answered.call.id}/status`;
    await vi.waitFor(async () => {
      expect(await stateIn(h, answered)).toMatchObject({ rev: 5 });
    });
    h.bridge.change = { run: "r_test", rev: 6, state: ENDED_STATE };
    h.service.noteCallEnded();
    await vi.waitFor(async () => {
      expect(await stateIn(h, answered)).toMatchObject({ rev: 6, state: { call: { phase: "idle" } } });
    });
    await vi.advanceTimersByTimeAsync(ENDED_STATUS_KEPT_MS - 1000);
    expect(await stateIn(h, answered)).toMatchObject({ rev: 6 });
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => {
      expect(h.fake.objects.get(key)?.byteLength).toBe(0);
    });
    await expect(stateIn(h, answered)).rejects.toThrow();
    // Nothing writes the state back afterwards: no heartbeat, no state change.
    h.service.noteStateChanged();
    await vi.advanceTimersByTimeAsync(STATUS_HEARTBEAT_MS * 3);
    expect(h.fake.objects.get(key)?.byteLength).toBe(0);
  });

  it("erases at once when the service stops, during the call or while the last state is kept", async () => {
    for (const ended of [false, true]) {
      const h = harness();
      const answered = await answeredCall(h);
      await vi.waitFor(async () => {
        expect(await stateIn(h, answered)).toMatchObject({ rev: 5 });
      });
      if (ended) {
        h.service.noteCallEnded();
        await vi.advanceTimersByTimeAsync(0);
      }
      await h.service.stop();
      await vi.waitFor(() => {
        expect(h.fake.objects.get(`calls/${answered.call.id}/status`)?.byteLength).toBe(0);
      });
    }
  });

  it("logs a failed erasure, without the state it could not erase", async () => {
    const fake = fakeStore();
    let failErase = false;
    const putObject = vi.fn<MailboxStore["putObject"]>((key, body, type) => {
      if (failErase && key.endsWith("/status") && body.byteLength === 0) return Promise.reject(new Error("AccessDenied"));
      return fake.store.putObject(key, body, type);
    });
    const h = harness({ fake, store: { ...fake.store, putObject } });
    const answered = await answeredCall(h);
    await vi.waitFor(async () => {
      expect(await stateIn(h, answered)).toMatchObject({ rev: 5 });
    });
    failErase = true;
    h.service.noteCallEnded();
    await vi.advanceTimersByTimeAsync(ENDED_STATUS_KEPT_MS);
    await vi.waitFor(() => {
      expect(h.events.filter((l) => l.kind === "mailbox.erase-failed")).toHaveLength(1);
    });
    const failed = h.events.filter((l) => l.kind === "mailbox.erase-failed");
    expect(failed[0]?.data).toEqual({ slot: "status", error: "AccessDenied" });
    expect(JSON.stringify(failed)).not.toContain("/repo");
  });

  // Bug: stop() issued the erasure and returned at once, so a bridge shutting down (Ctrl-C on
  // `vox start`) could exit before the erasure landed, leaving the last state for the URL's hours.
  it("resolves stop() only once the status erasure it started has landed", async () => {
    const fake = fakeStore();
    let landErase: () => void = () => undefined;
    const putObject = vi.fn<MailboxStore["putObject"]>((key, body, type) => {
      if (key.endsWith("/status") && body.byteLength === 0) {
        return new Promise((resolve) => {
          landErase = () => {
            void fake.store.putObject(key, body, type).then(resolve);
          };
        });
      }
      return fake.store.putObject(key, body, type);
    });
    const h = harness({ fake, store: { ...fake.store, putObject } });
    const answered = await answeredCall(h);
    await vi.waitFor(async () => {
      expect(await stateIn(h, answered)).toMatchObject({ rev: 5 });
    });
    let stopped = false;
    const stopping = h.service.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(STOP_ERASE_WAIT_MS / 2);
    expect(stopped).toBe(false);
    landErase();
    await stopping;
    expect(h.fake.objects.get(`calls/${answered.call.id}/status`)?.byteLength).toBe(0);
  });

  it("stops waiting for an erasure that hangs after STOP_ERASE_WAIT_MS", async () => {
    const fake = fakeStore();
    const putObject = vi.fn<MailboxStore["putObject"]>((key, body, type) =>
      body.byteLength === 0 ? new Promise<void>(() => undefined) : fake.store.putObject(key, body, type),
    );
    const h = harness({ fake, store: { ...fake.store, putObject } });
    const answered = await answeredCall(h);
    await vi.waitFor(async () => {
      expect(await stateIn(h, answered)).toMatchObject({ rev: 5 });
    });
    let stopped = false;
    const stopping = h.service.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(STOP_ERASE_WAIT_MS - 1);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(stopped).toBe(true);
  });

  it("resolves stop() at once when nothing is being erased", async () => {
    const h = harness();
    await h.service.mint();
    await expect(h.service.stop()).resolves.toBeUndefined();
  });
});

describe("MailboxService erasing a consumed offer", () => {
  // Bug: the accepted offer stayed in the bucket. It opens under the link key and carries the
  // reply key, so anyone who could read the bucket and held the link could open the claimant
  // answer and take the call's key and channel.
  it("overwrites the offer with nothing once it has read it, so its reply key leaves the bucket", async () => {
    const h = harness();
    const { link } = await answeredCall(h);
    await vi.waitFor(() => {
      expect(h.fake.objects.get(`calls/${link.id}/offer`)?.byteLength).toBe(0);
    });
    const left = h.fake.objects.get(`calls/${link.id}/offer`) ?? new Uint8Array(1);
    await expect(open(link.key, offerAad(link.id), left)).rejects.toThrow();
  });

  it("erases a consumed offer even when it is answered busy", async () => {
    const h = harness();
    // Minting is refused while a phone holds the call, so another phone takes it after the mint.
    const link = linkOf((await h.service.mint()).link);
    h.call.live = "phone";
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-2" }));
    await tick();
    await vi.waitFor(async () => {
      expect(await outerAnswer(h.fake, link)).toMatchObject({ outcome: { refused: "busy" } });
    });
    await vi.waitFor(() => {
      expect(h.fake.objects.get(`calls/${link.id}/offer`)?.byteLength).toBe(0);
    });
  });

  // Bug: an offer erasure was fired and forgotten, so a bridge stopped just after reading the offer
  // could exit before the overwrite landed, leaving the reply key in the bucket for the lifecycle
  // rule's day.
  it("resolves stop() only once an offer erasure still in flight has landed", async () => {
    const fake = fakeStore();
    let eraseStarted = false;
    let landErase: () => void = () => undefined;
    const putObject = vi.fn<MailboxStore["putObject"]>((key, body, type) => {
      if (key.endsWith("/offer") && body.byteLength === 0) {
        eraseStarted = true;
        return new Promise((resolve) => {
          landErase = () => {
            void fake.store.putObject(key, body, type).then(resolve);
          };
        });
      }
      return fake.store.putObject(key, body, type);
    });
    const h = harness({ fake, store: { ...fake.store, putObject } });
    const { link } = await answeredCall(h);
    await vi.waitFor(() => {
      expect(eraseStarted).toBe(true);
    });
    expect(h.fake.objects.get(`calls/${link.id}/offer`)?.byteLength).toBeGreaterThan(0);
    let stopped = false;
    const stopping = h.service.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(STOP_ERASE_WAIT_MS / 2);
    expect(stopped).toBe(false);
    landErase();
    await stopping;
    expect(h.fake.objects.get(`calls/${link.id}/offer`)?.byteLength).toBe(0);
  });

  it("logs a failed offer erasure by slot, and still answers the phone", async () => {
    const fake = fakeStore();
    const putObject = vi.fn<MailboxStore["putObject"]>((key, body, type) =>
      key.endsWith("/offer") && body.byteLength === 0 ? Promise.reject(new Error("AccessDenied")) : fake.store.putObject(key, body, type),
    );
    const h = harness({ fake, store: { ...fake.store, putObject } });
    const { link } = await answeredCall(h);
    expect(await acceptedSdp(h.fake, link)).toBe("answer");
    await vi.waitFor(() => {
      expect(h.events.filter((l) => l.kind === "mailbox.erase-failed").map((l) => l.data)).toEqual([
        { slot: "offer", error: "AccessDenied" },
      ]);
    });
  });
});

/**
 * A store over `fake` whose calls matching `hangs` never settle, as a bucket request that was
 * accepted and never answered does; `hangs` is read at each call, so a test can start and stop it.
 */
function hangingStore(fake: FakeStore, hangs: { put?: (key: string, body: Uint8Array) => boolean; get?: (key: string) => boolean }): MailboxStore {
  return {
    ...fake.store,
    putObject: (key, body, type) => (hangs.put?.(key, body) === true ? new Promise<void>(() => undefined) : fake.store.putObject(key, body, type)),
    getObject: (key, max) => (hangs.get?.(key) === true ? new Promise<null>(() => undefined) : fake.store.getObject(key, max)),
  };
}

describe("MailboxService with a bucket call that never settles (unbounded store call bug)", () => {
  it("bounds a store call within the phone's staleness budget and the windows that wait on it", () => {
    // A hung status write, the write after it, and one phone poll must not read as a lost link.
    expect(STORE_CALL_TIMEOUT_MS + STATUS_HEARTBEAT_MS + STATUS_POLL_MS).toBeLessThan(STATUS_STALE_MS);
    // An erasure queued behind a hung write lands about when due; a hung offer read gives way
    // while the phone still waits for its answer.
    expect(STORE_CALL_TIMEOUT_MS).toBeLessThan(ENDED_STATUS_KEPT_MS / 2);
    expect(STORE_CALL_TIMEOUT_MS).toBeLessThan(ANSWER_WAIT_MS / 4);
  });

  // Bug: no store call had a bound, so a status write the bucket never answered held the erasure
  // queued behind it for as long as the bridge ran, and the call's last state stayed readable.
  it("still erases an ended call's status when the write ahead of the erasure never settles", async () => {
    const fake = fakeStore();
    let hang = false;
    let hung = 0;
    const put = (key: string, body: Uint8Array): boolean => {
      const hangs = hang && key.endsWith("/status") && body.byteLength > 0;
      if (hangs) hung++;
      return hangs;
    };
    const h = harness({ fake, store: hangingStore(fake, { put }) });
    const answered = await answeredCall(h);
    const key = `calls/${answered.call.id}/status`;
    await vi.waitFor(async () => {
      expect(await stateIn(h, answered)).toMatchObject({ rev: 5 });
    });
    hang = true;
    h.bridge.change = { run: "r_test", rev: 6, state: ENDED_STATE };
    // The call's last write (the ended state) is the one the bucket never answers.
    h.service.noteCallEnded();
    await vi.waitFor(() => {
      expect(hung).toBe(1);
    });
    await vi.advanceTimersByTimeAsync(ENDED_STATUS_KEPT_MS);
    // The erasure is due and queued behind the hung write. Any bound shorter than the keep window
    // lets it land within one more keep window.
    await vi.advanceTimersByTimeAsync(ENDED_STATUS_KEPT_MS);
    await vi.waitFor(() => {
      expect(h.fake.objects.get(key)?.byteLength).toBe(0);
    });
    expect(h.events.filter((l) => l.kind === "mailbox.status-write-failed").map((l) => l.data)).toEqual([
      { error: "the bucket did not answer a write within 5 s" },
    ]);
  });

  it("gives a mint's page upload its own, longer bound, so a slow uplink can still send the page", async () => {
    const fake = fakeStore();
    let uploads = 0;
    const put = (key: string): boolean => {
      const page = key.endsWith("/index.html");
      if (page) uploads++;
      return page;
    };
    const h = harness({ fake, store: hangingStore(fake, { put }) });
    let outcome: unknown = "pending";
    const minting = h.service.mint().catch((err: unknown) => {
      outcome = err;
    });
    // The page is sealed outside the fake clock; the bound starts when the upload does. (Each
    // check of vi.waitFor also moves the fake clock a little, so the steps below leave room.)
    await vi.waitFor(() => {
      expect(uploads).toBe(1);
    });
    await vi.advanceTimersByTimeAsync(STORE_CALL_TIMEOUT_MS * 4);
    expect(outcome).toBe("pending");
    await vi.advanceTimersByTimeAsync(PAGE_UPLOAD_TIMEOUT_MS);
    await minting;
    expect((outcome as Error).message).toBe("the bucket did not answer a write within 60 s");
  });

  it("bounds the page upload where only an upload that never ends meets it", () => {
    // The page copy is about half a megabyte; at about 75 kbit/s up it takes the whole bound.
    expect(PAGE_UPLOAD_TIMEOUT_MS).toBe(60_000);
    expect(PAGE_UPLOAD_TIMEOUT_MS).toBeGreaterThan(STORE_CALL_TIMEOUT_MS);
  });

  it("reports an erasure the bucket never answers by its reason", async () => {
    const fake = fakeStore();
    let hungErasures = 0;
    const put = (key: string, body: Uint8Array): boolean => {
      const hangs = key.endsWith("/status") && body.byteLength === 0;
      if (hangs) hungErasures++;
      return hangs;
    };
    const h = harness({ fake, store: hangingStore(fake, { put }) });
    const answered = await answeredCall(h);
    await vi.waitFor(async () => {
      expect(await stateIn(h, answered)).toMatchObject({ rev: 5 });
    });
    h.bridge.change = { run: "r_test", rev: 6, state: ENDED_STATE };
    h.service.noteCallEnded();
    // Each step of the clock waits for the write it depends on, which seals outside the fake clock.
    await vi.waitFor(async () => {
      expect(await stateIn(h, answered)).toMatchObject({ rev: 6 });
    });
    await vi.advanceTimersByTimeAsync(ENDED_STATUS_KEPT_MS);
    await vi.waitFor(() => {
      expect(hungErasures).toBe(1);
    });
    await vi.advanceTimersByTimeAsync(STORE_CALL_TIMEOUT_MS);
    await vi.waitFor(() => {
      expect(h.events.filter((l) => l.kind === "mailbox.erase-failed").map((l) => l.data)).toEqual([
        { slot: "status", error: "the bucket did not answer a write within 5 s" },
      ]);
    });
  });

  // Bug: a hung offer read kept the poll's one read in flight forever, so no offer was ever read.
  it("reads a later offer after a read that never settles, polling no faster than its interval", async () => {
    const fake = fakeStore();
    let reads = 0;
    let firstRead = true;
    const h = harness({
      fake,
      store: hangingStore(fake, {
        get: (key) => {
          if (!key.endsWith("/offer")) return false;
          reads++;
          const hangs = firstRead;
          firstRead = false;
          return hangs;
        },
      }),
    });
    const link = linkOf((await h.service.mint()).link);
    await tick();
    expect(reads).toBe(1);
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    // The phone waits ANSWER_WAIT_MS for its answer; the hung read must give way well inside it.
    let waited = 0;
    while (waited < ANSWER_WAIT_MS / 2 && reads < 2) {
      await tick();
      waited += OFFER_POLL_MS;
    }
    expect(reads).toBe(2);
    // One read at a time: the next waited for the hung one to give way.
    expect(waited).toBeGreaterThanOrEqual(STORE_CALL_TIMEOUT_MS);
    // The second read finds the offer; answering it needs no more of the fake clock.
    await vi.waitFor(() => {
      expect(h.fake.objects.has(`calls/${link.id}/answer`)).toBe(true);
    });
    expect(await acceptedSdp(h.fake, link)).toBe("answer");
  });

  // Bug: a write that never settled stopped every later write, so the phone's link went lost.
  it("keeps the phone's link open through one status write that never settles", async () => {
    const fake = fakeStore();
    let hangNext = false;
    const landed: number[] = [];
    const h = harness({
      fake,
      store: {
        ...fake.store,
        putObject: (key, body, type) => {
          if (key.endsWith("/status") && body.byteLength > 0 && hangNext) {
            hangNext = false;
            return new Promise<void>(() => undefined);
          }
          if (key.endsWith("/status")) landed.push(Date.now());
          return fake.store.putObject(key, body, type);
        },
      },
    });
    const answered = await answeredCall(h);
    await vi.waitFor(async () => {
      expect(await stateIn(h, answered)).toMatchObject({ rev: 5 });
    });
    hangNext = true;
    const before = landed.length;
    // Small steps, so each sealed write (WebCrypto, outside the fake clock) lands near its time.
    for (let t = 0; t < 4 * STATUS_HEARTBEAT_MS; t += 100) await vi.advanceTimersByTimeAsync(100);
    // From the last write the phone saw before the hung one, through every write after it.
    const times = landed.slice(before - 1);
    const gaps = times.slice(1).map((at, i) => at - (times[i] ?? at));
    expect(times.length).toBeGreaterThan(2);
    // The phone reads every STATUS_POLL_MS and calls the link lost after STATUS_STALE_MS unchanged.
    expect(Math.max(...gaps)).toBeLessThan(STATUS_STALE_MS - STATUS_POLL_MS);
  });
});

describe("MailboxService signing the call's channel", () => {
  // Bug: the call-time URLs were signed after the laptop's call was handed over, so a signing
  // failure (a credential that cannot be refreshed) dropped the laptop's call for nothing.
  it("signs before handing a laptop call over, so a signing failure leaves the laptop's call up", async () => {
    const fake = fakeStore();
    const presign = vi.fn<MailboxStore["presign"]>((method, key, ttlMs, contentType) =>
      key.endsWith("/status") ? Promise.reject(new Error("credential refresh failed")) : fake.store.presign(method, key, ttlMs, contentType),
    );
    const h = harness({ fake, store: { ...fake.store, presign } });
    h.call.live = "laptop";
    const link = linkOf((await h.service.mint()).link);
    await putOffer(h.fake, link, offerJson({ sdp: "v=0\r\n", clientId: "client-1" }));
    await tick();
    await vi.waitFor(() => {
      expect(h.events.some((l) => l.kind === "mailbox.answer-failed")).toBe(true);
    });
    expect(h.handOver).not.toHaveBeenCalled();
    expect(h.call.live).toBe("laptop");
    expect(h.answerOffer).not.toHaveBeenCalled();
  });
});

/** A storage or crypto operation held until the race's other participant has retired/consumed. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Cancellation retires acceptance before storage, independently of notice delivery (E8/E9). */
describe("MailboxService.cancel", () => {
  it("retires synchronously and seals a mailbox-wide terminal notice without accepting a later offer", async () => {
    const h = harness();
    h.call.live = "laptop";
    const minted = await h.service.mint();
    const ticket = linkOf(minted.link);
    const cancelling = h.service.cancel(minted.id);
    expect(h.service.status().pending).toBeNull();
    await cancelling;
    expect(await outerAnswer(h.fake, ticket)).toEqual({ cancelled: true });
    await putOffer(h.fake, ticket, offerJson({ sdp: "offer", clientId: "phone" }));
    await tick();
    expect(h.answerOffer).not.toHaveBeenCalled();
    expect(h.handOver).not.toHaveBeenCalled();
    expect(h.abortCall).not.toHaveBeenCalled();
    expect(await outerAnswer(h.fake, ticket)).toEqual({ cancelled: true });
    await expect(h.service.cancel(minted.id)).rejects.toThrow(/no longer pending/i);
  });

  it("discards an offer GET completed after cancellation", async () => {
    const fake = fakeStore();
    const read = deferred<Uint8Array | null>();
    const entered = vi.fn();
    const h = harness({ fake, store: { ...fake.store, getObject: () => { entered(); return read.promise; } } });
    const minted = await h.service.mint();
    const ticket = linkOf(minted.link);
    await putOffer(fake, ticket, offerJson({ sdp: "offer", clientId: "phone" }));
    await tick();
    expect(entered).toHaveBeenCalledOnce();
    await h.service.cancel(minted.id);
    // Keep this GET race independent of WebCrypto's worker scheduling. The decryption race
    // below exercises real cryptography; here a wrongly admitted read completes immediately.
    const decrypt = vi.spyOn(crypto.subtle, "decrypt").mockResolvedValueOnce(
      new TextEncoder().encode(offerJson({ sdp: "offer", clientId: "phone" })).buffer,
    );
    read.resolve(fake.objects.get(`calls/${minted.id}/offer`) ?? null);
    await tick();
    decrypt.mockRestore();
    expect(h.answerOffer).not.toHaveBeenCalled();
    expect(h.handOver).not.toHaveBeenCalled();
    expect(h.abortCall).not.toHaveBeenCalled();
    expect(await outerAnswer(fake, ticket)).toEqual({ cancelled: true });
  });

  it("discards decryption completed after cancellation", async () => {
    const h = harness();
    const minted = await h.service.mint();
    const ticket = linkOf(minted.link);
    await putOffer(h.fake, ticket, offerJson({ sdp: "offer", clientId: "phone" }));
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    const gate = deferred<ArrayBuffer>();
    const entered = deferred<undefined>();
    const spy = vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => {
      const plain = await decrypt(...args);
      entered.resolve(undefined);
      await gate.promise;
      return plain;
    });
    await tick();
    await entered.promise;
    await h.service.cancel(minted.id);
    gate.resolve(new ArrayBuffer(0));
    await tick();
    spy.mockRestore();
    expect(h.answerOffer).not.toHaveBeenCalled();
    expect(h.handOver).not.toHaveBeenCalled();
    expect(h.abortCall).not.toHaveBeenCalled();
    expect(await outerAnswer(h.fake, ticket)).toEqual({ cancelled: true });
  });

  it("refuses after consumption without overwriting the answer or ending the call", async () => {
    const h = harness();
    const minted = await h.service.mint();
    const ticket = linkOf(minted.link);
    const creating = deferred<string>();
    h.answerOffer.mockReturnValueOnce(creating.promise);
    await putOffer(h.fake, ticket, offerJson({ sdp: "offer", clientId: "phone" }));
    await tick();
    await vi.waitFor(() => { expect(h.answerOffer).toHaveBeenCalledOnce(); });
    await expect(h.service.cancel(minted.id)).rejects.toThrow(/no longer pending/i);
    creating.resolve("accepted-sdp");
    await vi.waitFor(() => { expect(h.fake.objects.has(`calls/${minted.id}/answer`)).toBe(true); });
    expect(await acceptedSdp(h.fake, ticket)).toBe("accepted-sdp");
    expect(h.service.status().remoteLive).toBe(true);
    expect(h.abortCall).not.toHaveBeenCalled();
  });

  it("never clears a replacement link when an older cancellation finishes", async () => {
    const fake = fakeStore();
    const writing = deferred<undefined>();
    const h = harness({ fake, store: { ...fake.store, putObject: (key, body, type) => {
      if (key.endsWith("/answer")) return writing.promise.then(() => fake.store.putObject(key, body, type));
      return fake.store.putObject(key, body, type);
    } } });
    const a = await h.service.mint();
    const cancelling = h.service.cancel(a.id);
    const b = await h.service.mint();
    writing.resolve(undefined);
    await cancelling;
    await expect(h.service.cancel(a.id)).rejects.toThrow(/no longer pending/i);
    expect(h.service.status().pending?.id).toBe(b.id);
    await putOffer(fake, linkOf(b.link), offerJson({ sdp: "offer-b", clientId: "phone" }));
    await tick();
    await vi.waitFor(() => { expect(h.answerOffer).toHaveBeenCalledOnce(); });
    expect(h.answerOffer).toHaveBeenCalledWith({ sdpOffer: "offer-b", clientId: "phone", userName: null });
  });

  it("fails honestly on PUT failure but never restores local authority or retries notification", async () => {
    const fake = fakeStore();
    const put = vi.fn<MailboxStore["putObject"]>((key, body, type) => key.endsWith("/answer")
      ? Promise.reject(new Error("storage unavailable")) : fake.store.putObject(key, body, type));
    const h = harness({ fake, store: { ...fake.store, putObject: put } });
    const minted = await h.service.mint();
    await expect(h.service.cancel(minted.id)).rejects.toThrow(/disabled locally.*phone could not be told/i);
    expect(h.service.status().pending).toBeNull();
    await putOffer(fake, linkOf(minted.link), offerJson({ sdp: "offer", clientId: "phone" }));
    await tick();
    await expect(h.service.cancel(minted.id)).rejects.toThrow(/no longer pending/i);
    expect(h.answerOffer).not.toHaveBeenCalled();
    expect(put.mock.calls.filter(([key]) => key.endsWith("/answer"))).toHaveLength(1);
  });

  it("refuses missing, stale and expired IDs without changing the current link", async () => {
    const h = harness();
    await expect(h.service.cancel("missing")).rejects.toThrow(/no longer pending/i);
    const a = await h.service.mint();
    const b = await h.service.mint();
    await expect(h.service.cancel(a.id)).rejects.toThrow(/no longer pending/i);
    expect(h.service.status().pending?.id).toBe(b.id);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await expect(h.service.cancel(b.id)).rejects.toThrow(/no longer pending/i);
    expect(h.fake.objects.has(`calls/${b.id}/answer`)).toBe(false);
  });
});
