/**
 * The phone side of the mailbox exchange: the sealed offer PUT, the answer poll, and the three
 * failures the spec words for the user (expired link, no answer within a minute, laptop busy).
 * Expected values come from the spec, not from running the implementation. During the call the
 * page reaches the bridge only through the channel its accepted answer carried, never through
 * anything in the page copy, which every holder of the link can open.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md (Answer, failure wording)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { fromBase64Url, open, seal, toBase64Url } from "../../src/mailbox/crypto.js";
import type { BridgeState } from "@agtvox/contracts";
import { openDesiredState, sealMailboxState } from "../../src/mailbox/call-objects.js";
import {
  OFFER_SCHEMA,
  PHONE_COMMIT_WAIT_MS,
  answerAad,
  offerAad,
  sealCaller,
  sealClaimantAnswer,
  sealRoutes,
  type CallRoutes,
  type MailboxLink,
} from "../../src/mailbox/link.js";
import type { LinkState } from "../../src/web/bridge-connection.js";
import {
  ANSWER_POLL_MS,
  ANSWER_WAIT_MS,
  AnswerUnreadableError,
  CLAIM_REQUEST_TIMEOUT_MS,
  COMMIT_POLL_MS,
  LaptopBusyError,
  LaptopStoppingError,
  LinkExpiredError,
  LinkSpentError,
  LinkTakenError,
  LinkUnreadableError,
  NoAnswerError,
  mailboxExchange,
  mailboxTransport,
  spentLinkTransport,
  type PollTimers,
} from "../../src/web/mailbox-transport.js";

const LINK: MailboxLink = {
  v: 4,
  id: "mailbox-1",
  key: new Uint8Array(32).fill(9),
  offerPutUrl: "https://bucket.example/calls/m1/offer?sig=put",
  answerGetUrl: "https://bucket.example/calls/m1/answer?sig=get",
};

/** The channel the laptop's accepted answer gives the phone that offered: its own key and URLs. */
const CALL: CallRoutes = {
  id: LINK.id,
  callKey: new Uint8Array(32).fill(6),
  statusGetUrl: "https://bucket.example/calls/m1/status?sig=status",
  controlPutUrl: "https://bucket.example/calls/m1/control?sig=control",
  mediaPutUrl: "https://bucket.example/calls/m1/media?sig=media",
};

/** {@link CALL} as the claimant answer carries it. */
const CHANNEL = { key: toBase64Url(CALL.callKey), status: CALL.statusGetUrl, control: CALL.controlPutUrl, media: CALL.mediaPutUrl };

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

/** A signal nobody aborts, for exchanges that run to completion. */
const live = (): AbortSignal => new AbortController().signal;

/** A scripted `fetch`: the PUT gets `putStatus`; each GET takes the next scripted reply (last one repeats). */
function scriptedFetch(
  putStatus: number,
  answers: ((init: RequestInit | undefined, calls: readonly Call[]) => Promise<Response>)[],
): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  let next = 0;
  const fetchFn = ((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === "PUT") return Promise.resolve(new Response(null, { status: putStatus }));
    const reply = answers[Math.min(next, answers.length - 1)];
    next += 1;
    if (reply === undefined) throw new Error("no scripted answer");
    return reply(init, calls);
  }) as typeof fetch;
  return { fetchFn, calls };
}

/** A GET that never answers on its own, like a stalled connection; it honours its abort signal. */
const stalled = (init: RequestInit | undefined): Promise<Response> =>
  new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    signal.addEventListener("abort", () => {
      reject(signal.reason as Error);
    });
  });

const notYet = (): Promise<Response> => Promise.resolve(new Response("<Error>NoSuchKey</Error>", { status: 404 }));

/** A reply holding `plaintext` sealed as the outer answer, under the link key. */
async function sealedAnswer(plaintext: unknown): Promise<Response> {
  const body = await seal(LINK.key, answerAad(LINK.id), JSON.stringify(plaintext));
  return new Response(body.slice(), { status: 200 });
}

/** The offer the page PUT, opened as the laptop would (the latest PUT in `calls`). */
async function sentOffer(calls: readonly Call[]): Promise<z.infer<typeof OFFER_SCHEMA>> {
  const put = calls.findLast((c) => c.init?.method === "PUT");
  if (put === undefined) throw new Error("no offer was sent");
  const sealed = new Uint8Array(await new Response(put.init?.body).arrayBuffer());
  return OFFER_SCHEMA.parse(JSON.parse(await open(LINK.key, offerAad(LINK.id), sealed)));
}

/**
 * A reply accepting the page's offer as the laptop does: the outer answer addressed to the offer's
 * `clientId` and attempt (unless `to` or `attempt` say otherwise), with `sdp` sealed under the
 * offer's reply key.
 */
function accepted(sdp: string, address: { to?: string; attempt?: number } = {}) {
  return async (_init: RequestInit | undefined, calls: readonly Call[]): Promise<Response> => {
    const offer = await sentOffer(calls);
    const attempt = address.attempt ?? offer.attempt;
    const inner = await sealClaimantAnswer(fromBase64Url(offer.replyKey), LINK.id, attempt, { sdp, call: CHANNEL });
    return sealedAnswer({ attempt, to: address.to ?? offer.clientId, outcome: { accepted: inner } });
  };
}

/** A busy refusal addressed to `to` for attempt 1. */
const busy = (to = "phone-1") => (): Promise<Response> => sealedAnswer({ attempt: 1, to, outcome: { refused: "busy" } });

/** How long, in real time, {@link requested} waits for a request before failing the test. */
const REQUEST_WAIT_MS = 2000;

/**
 * Waits in real time, without moving the fake clock, until `calls` holds `count` requests.
 *
 * The exchange seals its offer with WebCrypto, which runs outside the fake clock and may take any
 * time on a loaded machine, so no fixed number of event-loop turns guarantees the PUT has gone out.
 * `vi.waitFor` is not used: under fake timers it advances the clock on every check, which would
 * shift the one-second polls and the one-minute deadline these tests measure exactly.
 */
async function requested(calls: readonly Call[], count: number): Promise<void> {
  await inRealTime(() => calls.length >= count, () => `expected ${String(count)} requests within ${String(REQUEST_WAIT_MS)} ms, saw ${String(calls.length)}`);
}

/**
 * Waits in real time, without moving the fake clock, until `reached` holds, for the same reason
 * as {@link requested}: work behind WebCrypto settles outside the fake clock.
 */
async function inRealTime(reached: () => boolean, failure: () => string): Promise<void> {
  const giveUp = performance.now() + REQUEST_WAIT_MS;
  while (!reached()) {
    if (performance.now() > giveUp) throw new Error(failure());
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

/**
 * Waits until the exchange has PUT its offer and sent its first answer GET. From then on its
 * one-minute deadline is armed at the current fake time and each later step (a GET, the sleep
 * before the next) waits only on fake timers and already-resolved fakes, so the clock can be
 * advanced and the polls counted exactly.
 */
async function polling(calls: readonly Call[]): Promise<void> {
  await requested(calls, 2);
}

/**
 * Observes the first poll sleep after an answer has been opened and rejected as stale.
 * A GET starting does not establish that boundary: sealing and opening its response use real
 * crypto, which must finish before advancing the fake clock can trigger the following GET.
 */
function pollClock(): { readonly timers: PollTimers; readonly sleeping: Promise<void> } {
  let report: () => void = () => undefined;
  const sleeping = new Promise<void>((resolve) => { report = resolve; });
  const timers: PollTimers = {
    setTimeout: ((fn: () => void, ms = 0) => {
      const handle = setTimeout(fn, ms);
      if (ms === ANSWER_POLL_MS) report();
      return handle;
    }) as typeof setTimeout,
    clearTimeout,
  };
  return { timers, sleeping };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("constants", () => {
  it("poll once a second and give up after a minute", () => {
    expect(ANSWER_POLL_MS).toBe(1000);
    expect(ANSWER_WAIT_MS).toBe(60_000);
  });
});

describe("error wording", () => {
  it("matches the spec", () => {
    expect(new LinkSpentError().message).toBe("This link has been used or has expired; ask the laptop for a fresh one.");
    expect(new LinkExpiredError().message).toBe("This link has expired; ask the laptop for a fresh one.");
    expect(new NoAnswerError().message).toBe("The laptop did not answer; it may be asleep, restarted, or the link is stale.");
    expect(new LaptopBusyError().message).toBe("Another phone already has this call.");
    expect(new LinkTakenError().message).toBe("This link is already in use on another phone. Ask for a new link on the laptop.");
    expect(new AnswerUnreadableError(new Error("x")).message).toBe(
      "The laptop's answer could not be read; ask for a fresh link.",
    );
  });
});

describe("mailboxExchange", () => {
  it("PUTs the offer sealed for the offer role, as octet-stream, to the offer URL", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [accepted("answer")]);
    await expect(mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live())).resolves.toEqual({ sdp: "answer", call: CALL });

    const put = calls[0];
    expect(put?.url).toBe(LINK.offerPutUrl);
    expect(put?.init?.method).toBe("PUT");
    expect(new Headers(put?.init?.headers).get("content-type")).toBe("application/octet-stream");
    const sealed = new Uint8Array(await new Response(put?.init?.body).arrayBuffer());
    const plaintext = OFFER_SCHEMA.parse(JSON.parse(await open(LINK.key, offerAad(LINK.id), sealed)));
    expect(plaintext).toEqual({ callDrop: true, standby: true, attempt: 1, sdp: "offer-sdp", clientId: "phone-1", replyKey: expect.any(String) as string });
    expect(fromBase64Url(plaintext.replyKey)).toHaveLength(32);
    // The offer must not open under the answer role (AAD binds the role).
    await expect(open(LINK.key, answerAad(LINK.id), sealed)).rejects.toThrow();
  });

  it("lets an older bridge read a new offer by ignoring its capability field", () => {
    const olderOffer = OFFER_SCHEMA.omit({ callDrop: true, standby: true });
    const parsed = olderOffer.parse({ callDrop: true, standby: true, attempt: 1, sdp: "offer-sdp", clientId: "phone-1", replyKey: toBase64Url(LINK.key) });
    expect(parsed).toEqual({ attempt: 1, sdp: "offer-sdp", clientId: "phone-1", replyKey: toBase64Url(LINK.key) });
  });

  it("names the call's user in the sealed offer when the link's page carries a name", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [accepted("answer")]);
    await mailboxExchange(LINK, "Ada", fetchFn)("offer-sdp", "phone-1", live());
    const sealed = new Uint8Array(await new Response(calls[0]?.init?.body).arrayBuffer());
    expect(JSON.parse(await open(LINK.key, offerAad(LINK.id), sealed))).toEqual({
      callDrop: true,
      standby: true,
      attempt: 1,
      sdp: "offer-sdp",
      clientId: "phone-1",
      user: "Ada",
      replyKey: expect.any(String) as string,
    });
  });

  it("reports an expired link when the PUT is refused with 403", async () => {
    const { fetchFn, calls } = scriptedFetch(403, [notYet]);
    await expect(mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LinkExpiredError);
    expect(calls).toHaveLength(1);
  });

  it("fails with the status for any other refused PUT", async () => {
    const { fetchFn } = scriptedFetch(500, [notYet]);
    await expect(mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live())).rejects.toThrow("500");
  });

  it("polls the answer URL uncached every second until the answer appears (third poll)", async () => {
    const forbidden = (): Promise<Response> => Promise.resolve(new Response(null, { status: 403 }));
    const { fetchFn, calls } = scriptedFetch(200, [notYet, forbidden, accepted("answer")]);
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live());
    let settled = false;
    void result.then(() => (settled = true), () => (settled = true));

    await polling(calls);
    expect(calls.map((c) => c.init?.method ?? "GET")).toEqual(["PUT", "GET"]);
    await vi.advanceTimersByTimeAsync(ANSWER_POLL_MS);
    expect(calls).toHaveLength(3);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(ANSWER_POLL_MS);

    await expect(result).resolves.toEqual({ sdp: "answer", call: CALL });
    const gets = calls.slice(1);
    expect(gets).toHaveLength(3);
    for (const get of gets) {
      expect(get.url).toBe(LINK.answerGetUrl);
      expect(get.init?.cache).toBe("no-store");
    }
  });

  it("reports a busy laptop when the sealed answer is the busy refusal", async () => {
    const { fetchFn } = scriptedFetch(200, [busy()]);
    await expect(mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LaptopBusyError);
  });

  it("reports a stopping laptop when the sealed answer is the stopping refusal", async () => {
    const { fetchFn } = scriptedFetch(200, [
      () => sealedAnswer({ attempt: 1, to: "phone-1", outcome: { refused: "stopping" } }),
    ]);
    const error = await mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LaptopStoppingError);
    expect((error as Error).message).toBe("Agent Vox on the laptop is stopping.");
  });

  // A phone page copy from a release that only knows `busy` cannot parse a refusal it has never
  // seen. It must fail with the generic unreadable-answer error at once, not poll until it times out.
  it("rejects a refusal value this page does not know as an unreadable answer, without waiting", async () => {
    const f = scriptedFetch(200, [() => sealedAnswer({ attempt: 1, to: "phone-1", outcome: { refused: "from-a-later-release" } })]);
    const error = await mailboxExchange(LINK, null, f.fetchFn)("offer-sdp", "phone-1", live()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AnswerUnreadableError);
    expect((error as Error).message).toBe("The laptop's answer could not be read; ask for a fresh link.");
    expect(f.calls.filter((c) => c.init?.method !== "PUT")).toHaveLength(1);
  });

  it("makes a fresh 32-byte reply key for each link's attempt", async () => {
    const first = scriptedFetch(200, [accepted("answer")]);
    const second = scriptedFetch(200, [accepted("answer")]);
    await mailboxExchange(LINK, null, first.fetchFn)("offer-sdp", "phone-1", live());
    await mailboxExchange(LINK, null, second.fetchFn)("offer-sdp", "phone-1", live());
    const [a, b] = [await sentOffer(first.calls), await sentOffer(second.calls)];
    expect(a.replyKey).not.toBe(b.replyKey);
    expect(a.replyKey).not.toBe(toBase64Url(LINK.key));
  });

  it("shows the link as taken when the answer is addressed to another phone's clientId", async () => {
    const { fetchFn } = scriptedFetch(200, [accepted("answer", { to: "phone-2" })]);
    await expect(mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LinkTakenError);
  });

  it("shows the link as taken, not busy, when another phone's offer was the one refused", async () => {
    const { fetchFn } = scriptedFetch(200, [busy("phone-2")]);
    await expect(mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LinkTakenError);
  });

  it("keeps waiting past an answer to another of its attempts, which cannot fit this connection", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [accepted("stale", { attempt: 2 }), accepted("answer")]);
    const clock = pollClock();
    const result = mailboxExchange(LINK, null, fetchFn, clock.timers)("offer-sdp", "phone-1", live());
    await clock.sleeping;
    await vi.advanceTimersByTimeAsync(ANSWER_POLL_MS);
    await expect(result).resolves.toEqual({ sdp: "answer", call: CALL });
    expect(calls.filter((c) => c.init?.method !== "PUT")).toHaveLength(2);
  });

  it("rejects an accepted answer whose inner layer was sealed under the link key, not the reply key", async () => {
    const forged = async (_init: RequestInit | undefined, calls: readonly Call[]): Promise<Response> => {
      const offer = await sentOffer(calls);
      const inner = await sealClaimantAnswer(LINK.key, LINK.id, 1, { sdp: "forged", call: CHANNEL });
      return sealedAnswer({ attempt: 1, to: offer.clientId, outcome: { accepted: inner } });
    };
    const { fetchFn } = scriptedFetch(200, [forged]);
    await expect(mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(
      AnswerUnreadableError,
    );
  });

  it("rejects a version-2 answer, which put the SDP in the outer layer", async () => {
    const { fetchFn } = scriptedFetch(200, [() => sealedAnswer({ sdp: "answer" })]);
    await expect(mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(
      AnswerUnreadableError,
    );
  });

  // Regression: a tampered answer surfaced WebCrypto's "operation-specific reason" and a
  // wrong-shape one a multi-line ZodError on the phone. Both are now one plain sentence.
  it("rejects an answer sealed for the wrong role instead of trusting it, in plain words", async () => {
    const body = await seal(LINK.key, offerAad(LINK.id), JSON.stringify({ sdp: "forged" }));
    const { fetchFn } = scriptedFetch(200, [() => Promise.resolve(new Response(body.slice(), { status: 200 }))]);
    await expect(mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live())).rejects.toThrow(
      "The laptop's answer could not be read; ask for a fresh link.",
    );
  });

  it("rejects an answer that opens but is not an answer, in plain words", async () => {
    const { fetchFn } = scriptedFetch(200, [() => sealedAnswer({ hello: "world" })]);
    await expect(mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live())).rejects.toSatisfy(
      (err: unknown) => err instanceof AnswerUnreadableError && err.message === "The laptop's answer could not be read; ask for a fresh link.",
    );
  });

  it("rejects an answer body that is not JSON once opened, in plain words", async () => {
    const body = await seal(LINK.key, answerAad(LINK.id), "not json");
    const { fetchFn } = scriptedFetch(200, [() => Promise.resolve(new Response(body.slice(), { status: 200 }))]);
    await expect(mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(
      AnswerUnreadableError,
    );
  });

  it("gives up with no answer after a minute, not before", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [notYet]);
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live());
    let settled = false;
    const assertion = expect(result).rejects.toBeInstanceOf(NoAnswerError);
    void result.then(() => (settled = true), () => (settled = true));

    await polling(calls);
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS - ANSWER_POLL_MS);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(ANSWER_POLL_MS);
    await assertion;
  });
});

describe("mailboxExchange cancellation", () => {
  // Regression: a hung-up attempt kept polling for a minute and its late NoAnswerError tore down
  // the newer call. The exchange must stop when its signal aborts and reject with the abort.
  it("stops polling and rejects with the abort when the caller aborts", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [notYet]);
    const ctl = new AbortController();
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", ctl.signal);
    const assertion = expect(result).rejects.toMatchObject({ name: "AbortError" });
    await polling(calls);
    await vi.advanceTimersByTimeAsync(2 * ANSWER_POLL_MS);
    const pollsBeforeAbort = calls.length;
    expect(pollsBeforeAbort).toBe(4); // the PUT and three GETs

    ctl.abort();
    await assertion;
    await vi.advanceTimersByTimeAsync(10 * ANSWER_POLL_MS);
    expect(calls).toHaveLength(pollsBeforeAbort);
  });

  it("is distinguishable from a real failure: the rejection is the signal's reason", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [notYet]);
    const ctl = new AbortController();
    const reason = new Error("superseded");
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", ctl.signal);
    const assertion = expect(result).rejects.toBe(reason);
    await polling(calls);
    ctl.abort(reason);
    await assertion;
  });

  it("aborts an in-flight GET, passing the signal to fetch", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [stalled]);
    const ctl = new AbortController();
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", ctl.signal);
    const assertion = expect(result).rejects.toMatchObject({ name: "AbortError" });
    await polling(calls);
    expect(calls[1]?.init?.signal?.aborted).toBe(false);
    ctl.abort();
    await assertion;
    expect(calls[1]?.init?.signal?.aborted).toBe(true);
  });

  it("passes the caller's signal to the offer PUT and does nothing when already aborted", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [notYet]);
    const ctl = new AbortController();
    ctl.abort();
    await expect(mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", ctl.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(calls).toHaveLength(0);

    const running = new AbortController();
    const stopped = expect(mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", running.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    await requested(calls, 1);
    expect(calls[0]?.init?.signal).toBe(running.signal);
    running.abort();
    await stopped;
  });

  it("cuts off a stalled GET at the one-minute deadline with NoAnswerError", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [stalled]);
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live());
    const assertion = expect(result).rejects.toBeInstanceOf(NoAnswerError);
    await polling(calls);
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    await assertion;
    expect(calls).toHaveLength(2); // the PUT and the one GET that never came back
  });
});

describe("mailboxExchange one-shot link", () => {
  // Regression: Hang up during connecting, then Start, PUT a second offer to the same mailbox. The
  // laptop never reads it, and the page applied the first offer's answer to the new connection.
  it("refuses a second call after the offer was sent, without touching the network", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [notYet]);
    const exchange = mailboxExchange(LINK, null, fetchFn);
    const first = new AbortController();
    const firstResult = exchange("offer-sdp", "phone-1", first.signal);
    const firstAssertion = expect(firstResult).rejects.toMatchObject({ name: "AbortError" });
    await polling(calls);
    first.abort();
    await firstAssertion;
    const callsAfterFirst = calls.length;
    expect(calls[0]?.init?.method).toBe("PUT");

    await expect(exchange("offer-sdp-2", "phone-1", live())).rejects.toBeInstanceOf(LinkSpentError);
    await vi.advanceTimersByTimeAsync(2 * ANSWER_POLL_MS);
    expect(calls).toHaveLength(callsAfterFirst);
  });

  it("stays spent after a completed call too", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [accepted("answer")]);
    const exchange = mailboxExchange(LINK, null, fetchFn);
    await expect(exchange("offer-sdp", "phone-1", live())).resolves.toEqual({ sdp: "answer", call: CALL });
    await expect(exchange("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LinkSpentError);
    expect(calls).toHaveLength(2);
  });

  it("is not spent by an attempt aborted before its offer was sent", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [accepted("answer")]);
    const exchange = mailboxExchange(LINK, null, fetchFn);
    const aborted = new AbortController();
    aborted.abort();
    await expect(exchange("offer-sdp", "phone-1", aborted.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(0);
    await expect(exchange("offer-sdp", "phone-1", live())).resolves.toEqual({ sdp: "answer", call: CALL });
  });
});

describe("spentLinkTransport", () => {
  it("has no bridge, and its exchange refuses with the spent-link wording", async () => {
    const t = spentLinkTransport("phone-1");
    expect(t.mode).toBe("mailbox");
    expect(Object.hasOwn(t, "fetch")).toBe(false);
    expect(t.bridge).toBeNull();
    expect(t.callBridge).toBeNull();
    await expect(t.exchange("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LinkSpentError);
  });
});

describe("mailboxTransport", () => {
  const TICKET = { v: LINK.v, id: LINK.id, key: LINK.key };
  const NO_SEALS = { routes: null, caller: null } as const;

  /** The plaintext of the offer the transport uploaded, given the page's sealed caller. */
  async function offerFor(caller: string | null): Promise<unknown> {
    const routes = await sealRoutes(TICKET, LINK);
    const { fetchFn, calls } = scriptedFetch(403, []);
    const t = mailboxTransport(TICKET, { routes, caller }, "phone-1", fetchFn);
    await expect(t.exchange("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LinkExpiredError);
    const sealed = new Uint8Array(await new Response(calls[0]?.init?.body).arrayBuffer());
    // The attempt and its fresh reply key are covered by the exchange's own tests.
    const { callDrop: _callDrop, standby: _standby, attempt: _attempt, replyKey: _replyKey, ...rest } = OFFER_SCHEMA.parse(JSON.parse(await open(LINK.key, offerAad(LINK.id), sealed)));
    return rest;
  }

  it("names the user sealed into the page copy in its offer, so the phone's call addresses them", async () => {
    expect(await offerFor(await sealCaller(TICKET, "Ada"))).toEqual({ sdp: "offer-sdp", clientId: "phone-1", user: "Ada" });
  });

  it("sends an unnamed offer when the page copy carries no caller", async () => {
    expect(await offerFor(null)).toEqual({ sdp: "offer-sdp", clientId: "phone-1" });
  });

  it("sends an unnamed offer, rather than failing the call, when the caller was sealed for another mailbox", async () => {
    expect(await offerFor(await sealCaller({ ...TICKET, id: "mailbox-2" }, "Ada"))).toEqual({
      sdp: "offer-sdp",
      clientId: "phone-1",
    });
  });

  it("has no user name of its own to pass on", () => {
    expect(mailboxTransport(TICKET, NO_SEALS, "phone-1").userName).toBeNull();
  });

  it("has no bridge connection", () => {
    const t = mailboxTransport(TICKET, NO_SEALS, "phone-1");
    expect(t.mode).toBe("mailbox");
    expect(t.clientId).toBe("phone-1");
    expect(Object.hasOwn(t, "fetch")).toBe(false);
    expect(t.bridge).toBeNull();
  });

  it("uploads the offer to the URL sealed in the page, not one from the link", async () => {
    const sealed = await sealRoutes(TICKET, LINK);
    const { fetchFn, calls } = scriptedFetch(403, []);
    const t = mailboxTransport(TICKET, { routes: sealed, caller: null }, "phone-1", fetchFn);
    await expect(t.exchange("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LinkExpiredError);
    expect(calls.map((c) => c.url)).toEqual([LINK.offerPutUrl]);
  });

  it("fails as unreadable when the page carries no routes, without touching the network", async () => {
    const { fetchFn, calls } = scriptedFetch(200, []);
    const t = mailboxTransport(TICKET, NO_SEALS, "phone-1", fetchFn);
    await expect(t.exchange("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LinkUnreadableError);
    expect(calls).toEqual([]);
  });

  it("fails as unreadable when the routes were sealed for another mailbox", async () => {
    const sealed = await sealRoutes({ ...TICKET, id: "mailbox-2" }, LINK);
    const { fetchFn, calls } = scriptedFetch(200, []);
    const t = mailboxTransport(TICKET, { routes: sealed, caller: null }, "phone-1", fetchFn);
    const err = await t.exchange("offer-sdp", "phone-1", live()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinkUnreadableError);
    expect((err as Error).message).toBe("This link could not be read; ask the laptop for a fresh one.");
    expect(calls).toEqual([]);
  });

  const STATE: BridgeState = {
    call: { phase: "live", media: "phone", placement: null },
    muted: false,
    session: { agent: "claude-code", label: "agentvox", cwd: "/repo", id: "s-1", bindingGeneration: 1, reachable: true, activitySeen: true },
    agent: { requests: [], lastEnded: null },
    permission: null,
    features: { remoteLinks: true, voice: { missing: [] } },
  };

  it("follows the bridge during the call through the status URL its accepted answer carried", async () => {
    const sealed = await sealRoutes(TICKET, LINK);
    const body = await sealMailboxState(CALL.callKey, CALL.id, { run: "r_1", rev: 4, state: STATE, acks: [] });
    const { fetchFn, calls } = scriptedFetch(200, [accepted("answer"), () => Promise.resolve(new Response(body.slice()))]);
    const t = mailboxTransport(TICKET, { routes: sealed, caller: null }, "phone-1", fetchFn);
    const states: unknown[] = [];
    const links: LinkState[] = [];
    // The page makes the call's connection while it connects, before the answer arrives.
    const bridge = t.callBridge?.({ onState: (s, rev, run) => states.push({ s, rev, run }), onLink: (l) => links.push(l) });
    bridge?.start();
    const answer = await t.exchange("offer-sdp", "phone-1", live());
    expect(answer.sdp).toBe("answer");
    expect(typeof answer.claimCall).toBe("function");
    await vi.waitFor(() => {
      expect(states).toEqual([{ s: STATE, rev: 4, run: "r_1" }]);
    });
    bridge?.stop();
    expect(links).toEqual(["connecting", "open"]);
    expect(calls.map((c) => c.url)).toEqual([LINK.offerPutUrl, LINK.answerGetUrl, CALL.statusGetUrl]);
    expect(calls[2]?.init?.method).toBeUndefined();
  });

  it("claims the call: acknowledges its media, gives the page the whole commit wait, then resolves on the committed status", async () => {
    const sealed = await sealRoutes(TICKET, LINK);
    const body = await sealMailboxState(CALL.callKey, CALL.id, { run: "r_1", rev: 4, state: STATE, acks: [] });
    const { fetchFn, calls } = scriptedFetch(200, [accepted("answer"), () => Promise.resolve(new Response(body.slice()))]);
    const t = mailboxTransport(TICKET, { routes: sealed, caller: null }, "phone-1", fetchFn);
    const answer = await t.exchange("offer-sdp", "phone-1", live());
    const waits: number[] = [];
    await answer.claimCall?.((waitMs) => waits.push(waitMs));
    expect(waits).toEqual([PHONE_COMMIT_WAIT_MS]);
    expect(calls.map((c) => c.url)).toEqual([LINK.offerPutUrl, LINK.answerGetUrl, CALL.mediaPutUrl, CALL.statusGetUrl]);
  });

  it("bug: defers to the bridge as it sends the media acknowledgement, which can land before its response (it waited for the response)", async () => {
    const sealed = await sealRoutes(TICKET, LINK);
    const body = await sealMailboxState(CALL.callKey, CALL.id, { run: "r_1", rev: 4, state: STATE, acks: [] });
    const { fetchFn: scripted } = scriptedFetch(200, [accepted("answer"), () => Promise.resolve(new Response(body.slice()))]);
    let respond = (): void => undefined;
    const held = new Promise<void>((resolve) => { respond = resolve; });
    const mediaSent = vi.fn();
    const fetchFn = (async (url: string, init?: RequestInit) => {
      if (url === CALL.mediaPutUrl) {
        mediaSent();
        await held;
      }
      return scripted(url, init);
    }) as typeof fetch;
    const t = mailboxTransport(TICKET, { routes: sealed, caller: null }, "phone-1", fetchFn);
    const answer = await t.exchange("offer-sdp", "phone-1", live());
    const waits: number[] = [];
    const claimed = answer.claimCall?.((waitMs) => waits.push(waitMs));
    await vi.waitFor(() => { expect(mediaSent).toHaveBeenCalled(); });
    expect(waits).toEqual([PHONE_COMMIT_WAIT_MS]);
    respond();
    await claimed;
  });

  it("bug: an acknowledgement whose response is lost or refused is sent again, not treated as the end of the claim (the phone gave up after it may have landed)", async () => {
    const sealed = await sealRoutes(TICKET, LINK);
    const body = await sealMailboxState(CALL.callKey, CALL.id, { run: "r_1", rev: 4, state: STATE, acks: [] });
    let statusReads = 0;
    const { fetchFn: scripted } = scriptedFetch(200, [accepted("answer"), () => {
      statusReads += 1;
      // The bridge commits only after the acknowledgement it already holds; until then, nothing.
      return Promise.resolve(statusReads < 3 ? new Response(null, { status: 404 }) : new Response(body.slice()));
    }]);
    let mediaPuts = 0;
    const fetchFn = ((url: string, init?: RequestInit) => {
      if (url === CALL.mediaPutUrl) {
        mediaPuts += 1;
        if (mediaPuts === 1) return Promise.reject(new TypeError("network connection lost"));
        if (mediaPuts === 2) return Promise.resolve(new Response(null, { status: 503 }));
      }
      return scripted(url, init);
    }) as typeof fetch;
    const t = mailboxTransport(TICKET, { routes: sealed, caller: null }, "phone-1", fetchFn);
    const answer = await t.exchange("offer-sdp", "phone-1", live());
    let claimed = false;
    void answer.claimCall?.(() => undefined).then(() => { claimed = true; });
    // vi.waitFor advances the faked clock by its interval on each check, driving the polls.
    await vi.waitFor(() => { expect(claimed).toBe(true); }, { interval: COMMIT_POLL_MS });
    expect(mediaPuts).toBe(3);
  });

  it("bug: a stalled acknowledgement send is abandoned, so the phone still sees the commit (one stall used up its wait)", async () => {
    const sealed = await sealRoutes(TICKET, LINK);
    const body = await sealMailboxState(CALL.callKey, CALL.id, { run: "r_1", rev: 4, state: STATE, acks: [] });
    const { fetchFn: scripted } = scriptedFetch(200, [accepted("answer"), () => Promise.resolve(new Response(body.slice()))]);
    let mediaPuts = 0;
    const fetchFn = ((url: string, init?: RequestInit) => {
      if (url === CALL.mediaPutUrl && ++mediaPuts === 1) return stalled(init);
      return scripted(url, init);
    }) as typeof fetch;
    const t = mailboxTransport(TICKET, { routes: sealed, caller: null }, "phone-1", fetchFn);
    const answer = await t.exchange("offer-sdp", "phone-1", live());
    const claim = { done: false };
    void answer.claimCall?.(() => undefined).then(() => { claim.done = true; });
    // Sealing and opening use WebCrypto, which settles in real time whatever the fake clock says,
    // so wait for the stalled send itself before moving the clock, and for the claim after it.
    await inRealTime(() => mediaPuts === 1, () => "expected the acknowledgement to be sent");
    // Exactly one request bound later the stall is abandoned; the status read then sees the
    // commit without any further fake time passing.
    await vi.advanceTimersByTimeAsync(CLAIM_REQUEST_TIMEOUT_MS);
    await inRealTime(() => claim.done, () => "expected the claim to see the commit one request bound after the stall");
    expect(mediaPuts).toBe(1);
  });

  it("states the phone's mute, sealed under the call key, to the control URL its accepted answer carried", async () => {
    const sealed = await sealRoutes(TICKET, LINK);
    const { fetchFn, calls } = scriptedFetch(200, [accepted("answer")]);
    const t = mailboxTransport(TICKET, { routes: sealed, caller: null }, "phone-1", fetchFn);
    await t.exchange("offer-sdp", "phone-1", live());
    const bridge = t.callBridge?.({ onState: () => undefined, onLink: () => undefined });
    void bridge?.send("call.setMuted", { muted: true });
    await vi.waitFor(() => {
      expect(calls).toHaveLength(3);
    });
    expect(calls[2]?.url).toBe(CALL.controlPutUrl);
    const put = new Uint8Array(calls[2]?.init?.body as ArrayBuffer);
    expect(await openDesiredState(CALL.callKey, CALL.id, put)).toEqual({ seq: 1, muted: true, call: "up", microphoneLost: false });
    await expect(openDesiredState(LINK.key, LINK.id, put)).rejects.toThrow();
  });

  it("reaches nothing when the page's routes cannot be opened, and a command fails", async () => {
    const { fetchFn, calls } = scriptedFetch(200, []);
    const t = mailboxTransport(TICKET, NO_SEALS, "phone-1", fetchFn);
    const states: unknown[] = [];
    const bridge = t.callBridge?.({ onState: (s) => states.push(s), onLink: () => undefined });
    bridge?.start();
    await expect(t.exchange("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LinkUnreadableError);
    await expect(bridge?.send("call.hangUp", {})).resolves.toEqual({
      ok: false,
      reason: "failed",
      message: "This phone is not on the call.",
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(states).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("reaches no call-time object when another phone took the link, and a command fails", async () => {
    const sealed = await sealRoutes(TICKET, LINK);
    const { fetchFn, calls } = scriptedFetch(200, [accepted("answer", { to: "phone-2" })]);
    const t = mailboxTransport(TICKET, { routes: sealed, caller: null }, "phone-1", fetchFn);
    const states: unknown[] = [];
    const bridge = t.callBridge?.({ onState: (s) => states.push(s), onLink: () => undefined });
    bridge?.start();
    await expect(t.exchange("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LinkTakenError);
    await expect(bridge?.send("call.hangUp", {})).resolves.toMatchObject({ ok: false, reason: "failed" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(states).toEqual([]);
    expect(calls.map((c) => c.url)).toEqual([LINK.offerPutUrl, LINK.answerGetUrl]);
  });

  it("keeps waiting for the channel after an attempt abandoned before its offer went out", async () => {
    const sealed = await sealRoutes(TICKET, LINK);
    const { fetchFn, calls } = scriptedFetch(200, [accepted("answer")]);
    const t = mailboxTransport(TICKET, { routes: sealed, caller: null }, "phone-1", fetchFn);
    const bridge = t.callBridge?.({ onState: () => undefined, onLink: () => undefined });
    const aborted = new AbortController();
    aborted.abort();
    await expect(t.exchange("offer-sdp", "phone-1", aborted.signal)).rejects.toMatchObject({ name: "AbortError" });
    await t.exchange("offer-sdp", "phone-1", live());
    void bridge?.send("call.setMuted", { muted: true });
    await vi.waitFor(() => {
      expect(calls.at(-1)?.url).toBe(CALL.controlPutUrl);
    });
  });

  it("settles a command failed once stopped before any answer arrived", async () => {
    const t = mailboxTransport(TICKET, { routes: await sealRoutes(TICKET, LINK), caller: null }, "phone-1", scriptedFetch(200, []).fetchFn);
    const bridge = t.callBridge?.({ onState: () => undefined, onLink: () => undefined });
    bridge?.stop();
    await expect(bridge?.send("call.hangUp", {})).resolves.toMatchObject({ ok: false, reason: "failed" });
    await expect(bridge?.finish()).resolves.toBeNull();
  });

  it("stays one-shot across attempts: a second attempt does not upload again", async () => {
    const sealed = await sealRoutes(TICKET, LINK);
    const { fetchFn, calls } = scriptedFetch(403, []);
    const t = mailboxTransport(TICKET, { routes: sealed, caller: null }, "phone-1", fetchFn);
    await expect(t.exchange("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LinkExpiredError);
    await expect(t.exchange("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LinkSpentError);
    expect(calls).toHaveLength(1);
  });
});


/** A cancellation is mailbox-wide and authenticated, never a claimant-bound SDP answer. */
describe("cancelled mailbox", () => {
  it("reports cancellation on the first fresh answer read and remains single-use", async () => {
    const f = scriptedFetch(200, [() => sealedAnswer({ cancelled: true })]);
    const exchange = mailboxExchange(LINK, null, f.fetchFn);
    await expect(exchange("offer", "phone", live())).rejects.toThrow(/cancelled.*fresh link/i);
    expect(f.calls.filter(c => c.init?.method !== "PUT")).toHaveLength(1);
    expect(f.calls.at(-1)?.init?.cache).toBe("no-store");
    await expect(exchange("offer", "phone", live())).rejects.toBeInstanceOf(LinkSpentError);
    expect(f.calls).toHaveLength(2);
  });

  it("notices cancellation while already polling an earlier attempt's answer", async () => {
    const f = scriptedFetch(200, [
      () => sealedAnswer({ attempt: 2, to: "phone", outcome: { refused: "busy" } }),
      () => sealedAnswer({ cancelled: true }),
    ]);
    const clock = pollClock();
    const result = mailboxExchange(LINK, null, f.fetchFn, clock.timers)("offer", "phone", live()).catch((e: unknown) => e);
    await clock.sleeping;
    expect(f.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(ANSWER_POLL_MS);
    expect(await result).toHaveProperty("message", expect.stringMatching(/cancelled.*fresh link/i));
    expect(f.calls.filter(c => c.init?.method !== "PUT").every(c => c.init?.cache === "no-store")).toBe(true);
  });

  it.each([{ cancelled: false }, { cancelled: true, sdp: "secret" }, { cancelled: true, to: "other" }, { cancelled: "true" }, { cancelled: true, attempt: 1, to: "phone", outcome: { refused: "busy" } }])(
    "rejects malformed cancellation %j", async (value) => {
      const f = scriptedFetch(200, [() => sealedAnswer(value)]);
      await expect(mailboxExchange(LINK, null, f.fetchFn)("offer", "phone", live())).rejects.toBeInstanceOf(AnswerUnreadableError);
    });

  it.each(["wrong-key", "wrong-aad", "plaintext"])("rejects an unauthenticated cancellation: %s", async (kind) => {
    const bytes = kind === "plaintext" ? new TextEncoder().encode('{"cancelled":true}')
      : await seal(kind === "wrong-key" ? new Uint8Array(32).fill(8) : LINK.key,
        kind === "wrong-aad" ? answerAad("another-mailbox") : answerAad(LINK.id), '{"cancelled":true}');
    const f = scriptedFetch(200, [() => Promise.resolve(new Response(bytes.slice()))]);
    await expect(mailboxExchange(LINK, null, f.fetchFn)("offer", "phone", live())).rejects.toBeInstanceOf(AnswerUnreadableError);
  });
});
