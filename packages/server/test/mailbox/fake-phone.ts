/**
 * A phone for tests that run a real bridge over the in-memory mailbox store: the page's own
 * mailbox code (the SDP exchange of `mailbox-transport.ts` and the call connection of
 * `mailbox-connection.ts`), with `fetch` answered from the {@link FakeStore} and its poll timers
 * run {@link TIME_SCALE} times faster. Its answer budget advances only when a test asks it to:
 * real storage and crypto must finish before a successful integration exchange can be asserted.
 * The transport unit tests own elapsed-time assertions about the production deadline.
 *
 * It starts with no secret beyond what any holder of the link holds: it reads the link's fragment
 * and the sealed routes in the page copy the bridge uploaded, exactly as a phone does. Only an
 * accepted exchange gives it the call's own channel, as it gives a real phone. A phone that never
 * joined is given, for its call connection, the strongest channel a link holder could build: the
 * call-time objects' paths, which the fake store serves without checking any signature, and the
 * link key. A real holder has no presigned URL to them at all, so this fake is more capable than
 * any real one, and the bridge must still neither tell it the call's state nor act on its writes.
 */
import { CONTROL_POLL_MS, ENDED_STATUS_KEPT_MS, MEDIA_POLL_MS,
  COMMIT_RETRY_MS, OFFER_POLL_MS, STATUS_HEARTBEAT_MS, type MailboxTimings } from "../../src/mailbox/mailbox.js";
import { sealMediaReady } from "../../src/mailbox/call-objects.js";
import { open, seal } from "../../src/mailbox/crypto.js";
import {
  OFFER_SCHEMA,
  offerAad,
  ROUTES_META_NAME,
  decodeLink,
  openRoutes,
  type CallRoutes,
  type LinkTicket,
  type MailboxLink,
} from "../../src/mailbox/link.js";
import { MailboxConnection } from "../../src/web/mailbox-connection.js";
import { ANSWER_WAIT_MS, mailboxExchange, type PollTimers } from "../../src/web/mailbox-transport.js";
import type { BridgeFollower } from "../../src/web/transport-types.js";
import type { FakeStore } from "./fake-store.js";

/** How much faster than the page's own the fake phone's poll timers run. */
export const TIME_SCALE = 50;

/** The bridge's mailbox intervals at the fake phone's pace, for a bridge it calls. */
export const FAST_MAILBOX_TIMINGS: MailboxTimings = {
  offerPollMs: OFFER_POLL_MS / TIME_SCALE,
  statusHeartbeatMs: STATUS_HEARTBEAT_MS / TIME_SCALE,
  controlPollMs: CONTROL_POLL_MS / TIME_SCALE,
  mediaPollMs: MEDIA_POLL_MS / TIME_SCALE,
  commitRetryMs: COMMIT_RETRY_MS / TIME_SCALE,
  endedStatusKeptMs: ENDED_STATUS_KEPT_MS / TIME_SCALE,
};

/** The fake phone's clock, running {@link TIME_SCALE} times faster, so staleness keeps pace too. */
function fastNow(): number {
  return Date.now() * TIME_SCALE;
}

/**
 * An exchange's poll cadence and answer budget are independent clocks. Polls yield to real I/O;
 * only an explicit elapse spends the budget. Otherwise load can consume a compressed minute
 * before the real bridge finishes its first answer, testing CPU scheduling rather than routing.
 */
function exchangeClock(): { readonly timers: PollTimers; readonly elapseAnswerWait: () => Promise<void> } {
  let expire: (() => void) | null = null;
  let armed: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => { armed = resolve; });
  // Timer handles are opaque to the transport. This token belongs only to this injected clock;
  // it is never passed to the platform's clearTimeout or used as a platform timer.
  const deadline = Symbol("answer deadline") as unknown as ReturnType<typeof setTimeout>;
  const timers: PollTimers = {
    setTimeout: ((fn: () => void, ms = 0) => {
      if (ms === ANSWER_WAIT_MS) {
        expire = fn;
        armed();
        return deadline;
      }
      return setTimeout(fn, ms / TIME_SCALE);
    }) as typeof setTimeout,
    clearTimeout: (handle) => {
      if (handle === deadline) expire = null;
      else clearTimeout(handle);
    },
  };
  return { timers, elapseAnswerWait: async () => { await ready; expire?.(); } };
}

/** Object key a fake presigned URL (`https://fake.s3/<key>?m=…`) names. */
function keyOf(url: string): string {
  return decodeURIComponent(new URL(url).pathname.slice(1));
}

/**
 * `fetch` over the fake store, as S3 answers presigned URLs: a GET returns the object or 403 (a
 * missing key, without list permission), a PUT stores the body.
 */
export function storeFetch(fake: FakeStore): typeof fetch {
  return (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const key = keyOf(url);
    if (init?.method === "PUT") {
      const body = init.body;
      let bytes: Uint8Array;
      if (body instanceof Uint8Array) bytes = Uint8Array.from(body);
      else if (body instanceof ArrayBuffer) bytes = new Uint8Array(body);
      else return Promise.reject(new Error("the fake phone PUTs bytes only"));
      fake.objects.set(key, bytes);
      fake.writes.push({ key, body: bytes });
      return Promise.resolve(new Response(null, { status: 200 }));
    }
    const object = fake.objects.get(key);
    return Promise.resolve(object === undefined ? new Response(null, { status: 403 }) : new Response(object.slice()));
  };
}

/** The sealed `<meta>` content `name` in the page copy uploaded for `ticket`, or null. */
function sealedMeta(fake: FakeStore, ticket: LinkTicket, name: string): string | null {
  const page = fake.objects.get(`calls/${ticket.id}/index.html`);
  if (page === undefined) throw new Error("no page uploaded");
  const match = new RegExp(`<meta name="${name}" content="([A-Za-z0-9_-]+)" />`).exec(new TextDecoder().decode(page));
  return match?.[1] ?? null;
}

/** A phone holding a minted link: it can answer for a call and then follow it. */
export interface FakePhone {
  /** The link as the phone opened it: ticket from the fragment, routes from the page copy. */
  readonly link: MailboxLink;
  /** Trades `sdp` for the bridge's answer through the mailbox, as `clientId`; rejects as the page would. */
  readonly exchange: (sdp: string, clientId: string) => Promise<string>;
  /** Writes the phone's media acknowledgement for its accepted call, as the page does once its media is up. */
  readonly acknowledgeMedia: () => Promise<void>;
  /** Spends the pending exchange's answer budget after its upload; no real-time wait. */
  readonly elapseAnswerWait: () => Promise<void>;
  /** The call channel the accepted answer gave this phone; null until an exchange is accepted. */
  readonly call: () => CallRoutes | null;
  /**
   * The phone's call connection to the bridge, not yet started: on its accepted channel, or, for a
   * phone that never joined, on the link holder's channel (see the module comment).
   */
  readonly connect: (follower: BridgeFollower) => MailboxConnection;
}

/** The most a holder of `link` can aim at the call-time objects: their paths, unsigned, and the link key. */
function holderChannel(link: MailboxLink): CallRoutes {
  return {
    id: link.id,
    callKey: link.key,
    statusGetUrl: `https://fake.s3/calls/${link.id}/status`,
    controlPutUrl: `https://fake.s3/calls/${link.id}/control`,
    mediaPutUrl: `https://fake.s3/calls/${link.id}/media`,
  };
}

/** Opens `mintedLink` (the page URL with its `#m=` fragment) on a fake phone over `fake`. */
export async function openOnPhone(fake: FakeStore, mintedLink: string, legacyOffer = false, autoAcknowledge = true): Promise<FakePhone> {
  const ticket = decodeLink(new URL(mintedLink).hash);
  if (ticket === null) throw new Error("not a remote link");
  const routes = sealedMeta(fake, ticket, ROUTES_META_NAME);
  if (routes === null) throw new Error("page carries no routes");
  const link = await openRoutes(ticket, routes);
  const fetchStore = storeFetch(fake);
  // Older pages omit the capability. Re-seal their offer so the real bridge sees that wire shape.
  const fetchFn: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (legacyOffer && url === link.offerPutUrl && init?.method === "PUT") {
      const bytes = new Uint8Array(await new Response(init.body).arrayBuffer());
      const { callDrop: _callDrop, ...offer } = OFFER_SCHEMA.parse(JSON.parse(await open(link.key, offerAad(link.id), bytes)));
      const body = await seal(link.key, offerAad(link.id), JSON.stringify(offer));
      return fetchStore(input, { ...init, body: body.slice().buffer });
    }
    return fetchStore(input, init);
  };
  // Links minted by a launcher name no user; the phone's offer then names none either.
  const clock = exchangeClock();
  const sdpExchange = mailboxExchange(link, null, fetchFn, clock.timers);
  let call: CallRoutes | null = null;
  const acknowledgeMedia = async (): Promise<void> => {
    if (call === null) throw new Error("The phone has no answer.");
    const body = await sealMediaReady(call.callKey, call.id);
    await fetchStore(call.mediaPutUrl, { method: "PUT", body: body.slice() });
  };
  return {
    link,
    acknowledgeMedia,
    elapseAnswerWait: clock.elapseAnswerWait,
    exchange: async (sdp, clientId) => {
      const accepted = await sdpExchange(sdp, clientId, new AbortController().signal);
      call = accepted.call;
      if (autoAcknowledge) await acknowledgeMedia();
      return accepted.sdp;
    },
    call: () => call,
    connect: (follower) =>
      new MailboxConnection({
        call: call ?? holderChannel(link),
        ...follower,
        fetchFn,
        now: fastNow,
        setTimer: (fn, ms) => {
          const handle = setTimeout(fn, ms / TIME_SCALE);
          return () => {
            clearTimeout(handle);
          };
        },
      }),
  };
}
