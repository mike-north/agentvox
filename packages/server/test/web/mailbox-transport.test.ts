/**
 * The phone side of the mailbox exchange: the sealed offer PUT, the answer poll, and the three
 * failures the spec words for the user (expired link, no answer within a minute, laptop busy).
 * Expected values come from the spec, not from running the implementation.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md (Answer, failure wording)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { open, seal } from "../../src/mailbox/crypto.js";
import {
  CONTROL_SCHEMA,
  OFFER_SCHEMA,
  answerAad,
  controlAad,
  offerAad,
  sealCaller,
  sealRoutes,
  statusAad,
  type MailboxLink,
} from "../../src/mailbox/link.js";
import {
  ANSWER_POLL_MS,
  ANSWER_WAIT_MS,
  AnswerUnreadableError,
  LaptopBusyError,
  LinkExpiredError,
  LinkSpentError,
  LinkUnreadableError,
  NoAnswerError,
  mailboxExchange,
  mailboxTransport,
  spentLinkTransport,
} from "../../src/web/mailbox-transport.js";

const LINK: MailboxLink = {
  v: 2,
  id: "mailbox-1",
  key: new Uint8Array(32).fill(9),
  offerPutUrl: "https://bucket.example/calls/m1/offer?sig=put",
  answerGetUrl: "https://bucket.example/calls/m1/answer?sig=get",
  statusGetUrl: "https://bucket.example/calls/m1/status?sig=status",
  controlPutUrl: "https://bucket.example/calls/m1/control?sig=control",
};

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

/** A signal nobody aborts, for exchanges that run to completion. */
const live = (): AbortSignal => new AbortController().signal;

/** A scripted `fetch`: the PUT gets `putStatus`; each GET takes the next scripted reply (last one repeats). */
function scriptedFetch(
  putStatus: number,
  answers: ((init: RequestInit | undefined) => Promise<Response>)[],
): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  let next = 0;
  const fetchFn = ((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === "PUT") return Promise.resolve(new Response(null, { status: putStatus }));
    const reply = answers[Math.min(next, answers.length - 1)];
    next += 1;
    if (reply === undefined) throw new Error("no scripted answer");
    return reply(init);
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

async function sealedAnswer(plaintext: unknown): Promise<Response> {
  const body = await seal(LINK.key, answerAad(LINK.id), JSON.stringify(plaintext));
  return new Response(body.slice(), { status: 200 });
}

/** Lets real async work (WebCrypto, fetch fakes) finish between fake-clock steps. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

/** Advances the fake clock one poll interval at a time, settling real async work around each step. */
async function advance(ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += ANSWER_POLL_MS) {
    await settle();
    await vi.advanceTimersByTimeAsync(ANSWER_POLL_MS);
  }
  await settle();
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
    expect(new AnswerUnreadableError(new Error("x")).message).toBe(
      "The laptop's answer could not be read; ask for a fresh link.",
    );
  });
});

describe("mailboxExchange", () => {
  it("PUTs the offer sealed for the offer role, as octet-stream, to the offer URL", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [() => sealedAnswer({ sdp: "answer" })]);
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live());
    await advance(0);
    await expect(result).resolves.toEqual({ sdp: "answer" });

    const put = calls[0];
    expect(put?.url).toBe(LINK.offerPutUrl);
    expect(put?.init?.method).toBe("PUT");
    expect(new Headers(put?.init?.headers).get("content-type")).toBe("application/octet-stream");
    const sealed = new Uint8Array(await new Response(put?.init?.body).arrayBuffer());
    const plaintext = OFFER_SCHEMA.parse(JSON.parse(await open(LINK.key, offerAad(LINK.id), sealed)));
    expect(plaintext).toEqual({ sdp: "offer-sdp", clientId: "phone-1" });
    // The offer must not open under the answer role (AAD binds the role).
    await expect(open(LINK.key, answerAad(LINK.id), sealed)).rejects.toThrow();
  });

  it("names the call's user in the sealed offer when the link's page carries a name", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [() => sealedAnswer({ sdp: "answer" })]);
    const result = mailboxExchange(LINK, "Ada", fetchFn)("offer-sdp", "phone-1", live());
    await advance(0);
    await result;
    const sealed = new Uint8Array(await new Response(calls[0]?.init?.body).arrayBuffer());
    expect(JSON.parse(await open(LINK.key, offerAad(LINK.id), sealed))).toEqual({
      sdp: "offer-sdp",
      clientId: "phone-1",
      user: "Ada",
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
    const { fetchFn, calls } = scriptedFetch(200, [notYet, forbidden, () => sealedAnswer({ sdp: "answer" })]);
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live());
    let settled = false;
    void result.then(() => (settled = true), () => (settled = true));

    await advance(0);
    expect(calls.map((c) => c.init?.method ?? "GET")).toEqual(["PUT", "GET"]);
    await advance(ANSWER_POLL_MS);
    expect(calls).toHaveLength(3);
    expect(settled).toBe(false);
    await advance(ANSWER_POLL_MS);

    await expect(result).resolves.toEqual({ sdp: "answer" });
    const gets = calls.slice(1);
    expect(gets).toHaveLength(3);
    for (const get of gets) {
      expect(get.url).toBe(LINK.answerGetUrl);
      expect(get.init?.cache).toBe("no-store");
    }
  });

  it("reports a busy laptop when the sealed answer is the busy refusal", async () => {
    const { fetchFn } = scriptedFetch(200, [() => sealedAnswer({ error: "busy" })]);
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live());
    const assertion = expect(result).rejects.toBeInstanceOf(LaptopBusyError);
    await advance(0);
    await assertion;
  });

  // Regression: a tampered answer surfaced WebCrypto's "operation-specific reason" and a
  // wrong-shape one a multi-line ZodError on the phone. Both are now one plain sentence.
  it("rejects an answer sealed for the wrong role instead of trusting it, in plain words", async () => {
    const body = await seal(LINK.key, offerAad(LINK.id), JSON.stringify({ sdp: "forged" }));
    const { fetchFn } = scriptedFetch(200, [() => Promise.resolve(new Response(body.slice(), { status: 200 }))]);
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live());
    const assertion = expect(result).rejects.toThrow("The laptop's answer could not be read; ask for a fresh link.");
    await advance(0);
    await assertion;
  });

  it("rejects an answer that opens but is not an answer, in plain words", async () => {
    const { fetchFn } = scriptedFetch(200, [() => sealedAnswer({ hello: "world" })]);
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live());
    const assertion = expect(result).rejects.toSatisfy(
      (err: unknown) => err instanceof AnswerUnreadableError && err.message === "The laptop's answer could not be read; ask for a fresh link.",
    );
    await advance(0);
    await assertion;
  });

  it("rejects an answer body that is not JSON once opened, in plain words", async () => {
    const body = await seal(LINK.key, answerAad(LINK.id), "not json");
    const { fetchFn } = scriptedFetch(200, [() => Promise.resolve(new Response(body.slice(), { status: 200 }))]);
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live());
    const assertion = expect(result).rejects.toBeInstanceOf(AnswerUnreadableError);
    await advance(0);
    await assertion;
  });

  it("gives up with no answer after a minute, not before", async () => {
    const { fetchFn } = scriptedFetch(200, [notYet]);
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live());
    let settled = false;
    const assertion = expect(result).rejects.toBeInstanceOf(NoAnswerError);
    void result.then(() => (settled = true), () => (settled = true));

    await advance(ANSWER_WAIT_MS - ANSWER_POLL_MS);
    expect(settled).toBe(false);
    await advance(ANSWER_POLL_MS);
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
    await advance(2 * ANSWER_POLL_MS);
    const pollsBeforeAbort = calls.length;
    expect(pollsBeforeAbort).toBe(4); // the PUT and three GETs

    ctl.abort();
    await settle();
    await assertion;
    await advance(10 * ANSWER_POLL_MS);
    expect(calls).toHaveLength(pollsBeforeAbort);
  });

  it("is distinguishable from a real failure: the rejection is the signal's reason", async () => {
    const { fetchFn } = scriptedFetch(200, [notYet]);
    const ctl = new AbortController();
    const reason = new Error("superseded");
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", ctl.signal);
    const assertion = expect(result).rejects.toBe(reason);
    await advance(0);
    ctl.abort(reason);
    await assertion;
  });

  it("aborts an in-flight GET, passing the signal to fetch", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [stalled]);
    const ctl = new AbortController();
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", ctl.signal);
    const assertion = expect(result).rejects.toMatchObject({ name: "AbortError" });
    await advance(0);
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
    void mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", running.signal).catch(() => undefined);
    await advance(0);
    expect(calls[0]?.init?.signal).toBe(running.signal);
    running.abort();
    await settle();
  });

  it("cuts off a stalled GET at the one-minute deadline with NoAnswerError", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [stalled]);
    const result = mailboxExchange(LINK, null, fetchFn)("offer-sdp", "phone-1", live());
    const assertion = expect(result).rejects.toBeInstanceOf(NoAnswerError);
    await advance(ANSWER_WAIT_MS);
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
    await advance(0);
    first.abort();
    await firstAssertion;
    const callsAfterFirst = calls.length;
    expect(calls[0]?.init?.method).toBe("PUT");

    await expect(exchange("offer-sdp-2", "phone-1", live())).rejects.toBeInstanceOf(LinkSpentError);
    await advance(2 * ANSWER_POLL_MS);
    expect(calls).toHaveLength(callsAfterFirst);
  });

  it("stays spent after a completed call too", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [() => sealedAnswer({ sdp: "answer" })]);
    const exchange = mailboxExchange(LINK, null, fetchFn);
    const result = exchange("offer-sdp", "phone-1", live());
    await advance(0);
    await expect(result).resolves.toEqual({ sdp: "answer" });
    await expect(exchange("offer-sdp", "phone-1", live())).rejects.toBeInstanceOf(LinkSpentError);
    expect(calls).toHaveLength(2);
  });

  it("is not spent by an attempt aborted before its offer was sent", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [() => sealedAnswer({ sdp: "answer" })]);
    const exchange = mailboxExchange(LINK, null, fetchFn);
    const aborted = new AbortController();
    aborted.abort();
    await expect(exchange("offer-sdp", "phone-1", aborted.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(0);
    const result = exchange("offer-sdp", "phone-1", live());
    await advance(0);
    await expect(result).resolves.toEqual({ sdp: "answer" });
  });
});

describe("spentLinkTransport", () => {
  it("has no bridge, and its exchange refuses with the spent-link wording", async () => {
    const t = spentLinkTransport("phone-1");
    expect(t.mode).toBe("mailbox");
    expect(t.fetch).toBeNull();
    expect(t.eventsUrl).toBeNull();
    expect(t.watchBridge).toBeNull();
    expect(t.reportMute).toBeNull();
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
    return JSON.parse(await open(LINK.key, offerAad(LINK.id), sealed));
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

  it("has no bridge to fetch from or stream events from", () => {
    const t = mailboxTransport(TICKET, NO_SEALS, "phone-1");
    expect(t.mode).toBe("mailbox");
    expect(t.clientId).toBe("phone-1");
    expect(t.fetch).toBeNull();
    expect(t.eventsUrl).toBeNull();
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

  it("watches the bridge through the status URL sealed in the page", async () => {
    const sealed = await sealRoutes(TICKET, LINK);
    const status = {
      boundSession: { label: "agentvox", cwd: "/repo", sessionId: "s-1" },
      sessionReachable: true,
      voiceConnected: true,
      voiceMuted: false,
      activeDelegationId: null,
      pendingPermission: null,
      hooksSeen: true,
      mailbox: null,
    };
    const body = await seal(LINK.key, statusAad(LINK.id), JSON.stringify({ seq: 1, status }));
    const { fetchFn, calls } = scriptedFetch(200, [() => Promise.resolve(new Response(body.slice()))]);
    const t = mailboxTransport(TICKET, { routes: sealed, caller: null }, "phone-1", fetchFn);
    const readings: unknown[] = [];
    const watching = new AbortController();
    t.watchBridge?.((r) => readings.push(r), watching.signal);
    await vi.waitFor(() => {
      expect(readings.at(-1)).toEqual({ stream: "open", status });
    });
    watching.abort();
    expect(calls[0]?.url).toBe(LINK.statusGetUrl);
  });

  it("watches nothing when the page's routes cannot be opened", async () => {
    const { fetchFn, calls } = scriptedFetch(200, []);
    const t = mailboxTransport(TICKET, NO_SEALS, "phone-1", fetchFn);
    const readings: unknown[] = [];
    t.watchBridge?.((r) => readings.push(r), live());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(readings).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("reports the phone's mute by PUTting sealed controls to the control URL sealed in the page", async () => {
    const sealed = await sealRoutes(TICKET, LINK);
    const { fetchFn, calls } = scriptedFetch(200, []);
    const t = mailboxTransport(TICKET, { routes: sealed, caller: null }, "phone-1", fetchFn);
    t.reportMute?.(true);
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(calls[0]?.url).toBe(LINK.controlPutUrl);
    const body = new Uint8Array(calls[0]?.init?.body as ArrayBuffer);
    expect(CONTROL_SCHEMA.parse(JSON.parse(await open(LINK.key, controlAad(LINK.id), body)))).toEqual({
      seq: 1,
      muted: true,
    });
  });

  it("reports nothing when the page's routes cannot be opened", async () => {
    const { fetchFn, calls } = scriptedFetch(200, []);
    const t = mailboxTransport(TICKET, NO_SEALS, "phone-1", fetchFn);
    t.reportMute?.(true);
    await settle();
    expect(calls).toEqual([]);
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

