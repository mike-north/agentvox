/**
 * Tests for the phone's watch of the laptop bridge through the mailbox status object: it reads
 * `waiting` until a first status, `open` while `seq` keeps advancing, and `lost` once `seq` stops
 * advancing for {@link STATUS_STALE_MS}, keeping the last known status. Bodies that do not open
 * under the link's key for the status role are ignored. Expected values follow the mailbox design
 * (status published on change and every heartbeat while a phone holds the call).
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerStatus } from "../../src/core/contracts.js";
import { seal } from "../../src/mailbox/crypto.js";
import { answerAad, statusAad, type MailboxLink } from "../../src/mailbox/link.js";
import { STATUS_POLL_MS, STATUS_STALE_MS, watchBridgeStatus } from "../../src/web/mailbox-status.js";
import type { BridgeReading } from "../../src/web/transport-types.js";

const LINK: MailboxLink = {
  v: 2,
  id: "mailbox-1",
  key: new Uint8Array(32).fill(9),
  offerPutUrl: "https://bucket.example/calls/m1/offer?sig=put",
  answerGetUrl: "https://bucket.example/calls/m1/answer?sig=get",
  statusGetUrl: "https://bucket.example/calls/m1/status?sig=status",
  controlPutUrl: "https://bucket.example/calls/m1/control?sig=control",
};

const STATUS: ServerStatus = {
  boundSession: { label: "agentvox", cwd: "/repo", sessionId: "s-1" },
  sessionReachable: true,
  voiceConnected: true,
  voiceMuted: false,
  activeDelegationId: "d-1",
  pendingPermission: null,
  hooksSeen: true,
  mailbox: null,
};

/** A fetch whose status object is whatever `body` holds now: 404 while it is null. */
function statusFetch(): { fetchFn: typeof fetch; set: (body: Uint8Array | null) => void; urls: string[] } {
  let body: Uint8Array | null = null;
  const urls: string[] = [];
  const fetchFn = vi.fn<typeof fetch>((input) => {
    urls.push(input instanceof Request ? input.url : input.toString());
    return Promise.resolve(body === null ? new Response(null, { status: 404 }) : new Response(body.slice()));
  });
  return {
    fetchFn,
    set: (next) => {
      body = next;
    },
    urls,
  };
}

async function sealedStatus(seq: number, status: ServerStatus, aad = statusAad(LINK.id)): Promise<Uint8Array> {
  return seal(LINK.key, aad, JSON.stringify({ seq, status }));
}

/** Runs the watch, collecting readings; settles each poll's real WebCrypto before returning. */
function watch(fetchFn: typeof fetch, link: MailboxLink = LINK): { readings: BridgeReading[]; stop: () => void } {
  const readings: BridgeReading[] = [];
  const controller = new AbortController();
  watchBridgeStatus(link, (r) => readings.push(r), controller.signal, fetchFn);
  return {
    readings,
    stop: () => {
      controller.abort();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-01T10:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("watchBridgeStatus", () => {
  it("reads waiting until the bridge writes a first status", async () => {
    const { fetchFn, urls } = statusFetch();
    const w = watch(fetchFn);
    await vi.advanceTimersByTimeAsync(STATUS_POLL_MS);
    expect(w.readings).toEqual([{ stream: "waiting", status: null }]);
    expect(urls[0]).toBe(LINK.statusGetUrl);
    w.stop();
  });

  it("reads open with the status once one arrives", async () => {
    const s = statusFetch();
    s.set(await sealedStatus(1, STATUS));
    const w = watch(s.fetchFn);
    await vi.waitFor(() => {
      expect(w.readings.at(-1)).toEqual({ stream: "open", status: STATUS });
    });
    w.stop();
  });

  it("follows a newer status", async () => {
    const s = statusFetch();
    s.set(await sealedStatus(1, STATUS));
    const w = watch(s.fetchFn);
    await vi.waitFor(() => {
      expect(w.readings.at(-1)?.stream).toBe("open");
    });
    const idle = { ...STATUS, activeDelegationId: null };
    s.set(await sealedStatus(2, idle));
    await vi.advanceTimersByTimeAsync(STATUS_POLL_MS);
    await vi.waitFor(() => {
      expect(w.readings.at(-1)).toEqual({ stream: "open", status: idle });
    });
    w.stop();
  });

  it("reads lost, keeping the last status, once seq stops advancing", async () => {
    const s = statusFetch();
    s.set(await sealedStatus(1, STATUS));
    const w = watch(s.fetchFn);
    await vi.waitFor(() => {
      expect(w.readings.at(-1)?.stream).toBe("open");
    });
    // The same object is read again and again: the laptop stopped writing.
    await vi.advanceTimersByTimeAsync(STATUS_STALE_MS - STATUS_POLL_MS);
    expect(w.readings.at(-1)?.stream).toBe("open");
    await vi.advanceTimersByTimeAsync(STATUS_POLL_MS * 2);
    await vi.waitFor(() => {
      expect(w.readings.at(-1)).toEqual({ stream: "lost", status: STATUS });
    });
    w.stop();
  });

  it("reads lost when no status ever arrives", async () => {
    const { fetchFn } = statusFetch();
    const w = watch(fetchFn);
    await vi.advanceTimersByTimeAsync(STATUS_STALE_MS + STATUS_POLL_MS);
    expect(w.readings.at(-1)).toEqual({ stream: "lost", status: null });
    w.stop();
  });

  it("recovers to open when seq advances again after being lost", async () => {
    const s = statusFetch();
    s.set(await sealedStatus(1, STATUS));
    const w = watch(s.fetchFn);
    await vi.waitFor(() => {
      expect(w.readings.at(-1)?.stream).toBe("open");
    });
    await vi.advanceTimersByTimeAsync(STATUS_STALE_MS + STATUS_POLL_MS * 2);
    await vi.waitFor(() => {
      expect(w.readings.at(-1)?.stream).toBe("lost");
    });
    s.set(await sealedStatus(2, STATUS));
    await vi.advanceTimersByTimeAsync(STATUS_POLL_MS);
    await vi.waitFor(() => {
      expect(w.readings.at(-1)).toEqual({ stream: "open", status: STATUS });
    });
    w.stop();
  });

  it("ignores a body sealed for another role, never trusting it", async () => {
    const s = statusFetch();
    s.set(await sealedStatus(1, STATUS, answerAad(LINK.id)));
    const w = watch(s.fetchFn);
    await vi.advanceTimersByTimeAsync(STATUS_POLL_MS);
    expect(w.readings).toEqual([{ stream: "waiting", status: null }]);
    w.stop();
  });

  it("ignores a status whose seq does not advance", async () => {
    const s = statusFetch();
    s.set(await sealedStatus(2, STATUS));
    const w = watch(s.fetchFn);
    await vi.waitFor(() => {
      expect(w.readings.at(-1)?.stream).toBe("open");
    });
    s.set(await sealedStatus(1, { ...STATUS, activeDelegationId: null }));
    await vi.advanceTimersByTimeAsync(STATUS_POLL_MS);
    expect(w.readings.at(-1)).toEqual({ stream: "open", status: STATUS });
    w.stop();
  });

  it("does nothing for a link without a status URL", async () => {
    const { fetchFn } = statusFetch();
    const w = watch(fetchFn, { ...LINK, statusGetUrl: null });
    await vi.advanceTimersByTimeAsync(STATUS_POLL_MS * 3);
    expect(w.readings).toEqual([]);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("stops polling once aborted", async () => {
    const { fetchFn } = statusFetch();
    const w = watch(fetchFn);
    await vi.advanceTimersByTimeAsync(STATUS_POLL_MS);
    w.stop();
    const calls = vi.mocked(fetchFn).mock.calls.length;
    await vi.advanceTimersByTimeAsync(STATUS_POLL_MS * 5);
    expect(vi.mocked(fetchFn).mock.calls.length).toBe(calls);
  });
});
