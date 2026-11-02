/**
 * The phone side of the mailbox exchange: the sealed offer PUT, the answer poll, and the three
 * failures the spec words for the user (expired link, no answer within a minute, laptop busy).
 * Expected values come from the spec, not from running the implementation.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md (Answer, failure wording)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { open, seal } from "../../src/mailbox/crypto.js";
import { OFFER_SCHEMA, answerAad, offerAad, type MailboxLink } from "../../src/mailbox/link.js";
import {
  ANSWER_POLL_MS,
  ANSWER_WAIT_MS,
  LaptopBusyError,
  LinkExpiredError,
  NoAnswerError,
  mailboxExchange,
  mailboxTransport,
} from "../../src/web/mailbox-transport.js";

const LINK: MailboxLink = {
  v: 1,
  id: "mailbox-1",
  key: new Uint8Array(32).fill(9),
  offerPutUrl: "https://bucket.example/calls/m1/offer?sig=put",
  answerGetUrl: "https://bucket.example/calls/m1/answer?sig=get",
};

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

/** A scripted `fetch`: the PUT gets `putStatus`; each GET takes the next scripted reply (last one repeats). */
function scriptedFetch(putStatus: number, answers: (() => Promise<Response>)[]): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  let next = 0;
  const fetchFn = ((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === "PUT") return Promise.resolve(new Response(null, { status: putStatus }));
    const reply = answers[Math.min(next, answers.length - 1)];
    next += 1;
    if (reply === undefined) throw new Error("no scripted answer");
    return reply();
  }) as typeof fetch;
  return { fetchFn, calls };
}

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
    expect(new LinkExpiredError().message).toBe("This link has expired; ask the laptop for a fresh one.");
    expect(new NoAnswerError().message).toBe("The laptop did not answer; it may be asleep, restarted, or the link is stale.");
    expect(new LaptopBusyError().message).toBe("The laptop is on another call.");
  });
});

describe("mailboxExchange", () => {
  it("PUTs the offer sealed for the offer role, as octet-stream, to the offer URL", async () => {
    const { fetchFn, calls } = scriptedFetch(200, [() => sealedAnswer({ sdp: "answer" })]);
    const result = mailboxExchange(LINK, fetchFn)("offer-sdp", "phone-1");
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

  it("reports an expired link when the PUT is refused with 403", async () => {
    const { fetchFn, calls } = scriptedFetch(403, [notYet]);
    await expect(mailboxExchange(LINK, fetchFn)("offer-sdp", "phone-1")).rejects.toBeInstanceOf(LinkExpiredError);
    expect(calls).toHaveLength(1);
  });

  it("fails with the status for any other refused PUT", async () => {
    const { fetchFn } = scriptedFetch(500, [notYet]);
    await expect(mailboxExchange(LINK, fetchFn)("offer-sdp", "phone-1")).rejects.toThrow("500");
  });

  it("polls the answer URL uncached every second until the answer appears (third poll)", async () => {
    const forbidden = (): Promise<Response> => Promise.resolve(new Response(null, { status: 403 }));
    const { fetchFn, calls } = scriptedFetch(200, [notYet, forbidden, () => sealedAnswer({ sdp: "answer" })]);
    const result = mailboxExchange(LINK, fetchFn)("offer-sdp", "phone-1");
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
    const result = mailboxExchange(LINK, fetchFn)("offer-sdp", "phone-1");
    const assertion = expect(result).rejects.toBeInstanceOf(LaptopBusyError);
    await advance(0);
    await assertion;
  });

  it("rejects an answer sealed for the wrong role instead of trusting it", async () => {
    const body = await seal(LINK.key, offerAad(LINK.id), JSON.stringify({ sdp: "forged" }));
    const { fetchFn } = scriptedFetch(200, [() => Promise.resolve(new Response(body.slice(), { status: 200 }))]);
    const result = mailboxExchange(LINK, fetchFn)("offer-sdp", "phone-1");
    const assertion = expect(result).rejects.toThrow();
    await advance(0);
    await assertion;
  });

  it("gives up with no answer after a minute, not before", async () => {
    const { fetchFn } = scriptedFetch(200, [notYet]);
    const result = mailboxExchange(LINK, fetchFn)("offer-sdp", "phone-1");
    let settled = false;
    const assertion = expect(result).rejects.toBeInstanceOf(NoAnswerError);
    void result.then(() => (settled = true), () => (settled = true));

    await advance(ANSWER_WAIT_MS - ANSWER_POLL_MS);
    expect(settled).toBe(false);
    await advance(ANSWER_POLL_MS);
    await assertion;
  });
});

describe("mailboxTransport", () => {
  it("has no bridge to fetch from or stream events from", () => {
    const t = mailboxTransport(LINK, "phone-1");
    expect(t.mode).toBe("mailbox");
    expect(t.clientId).toBe("phone-1");
    expect(t.fetch).toBeNull();
    expect(t.eventsUrl).toBeNull();
  });
});

