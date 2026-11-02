/**
 * The phone's view of the laptop bridge during a remote call, read from the sealed status the
 * bridge rewrites in the mailbox (see `MailboxService` in `mailbox/mailbox.ts`).
 *
 * The phone has no line to the laptop once the call is set up, so this is how its pipeline learns
 * whether the bridge is still there and what the Claude session is doing. The bridge writes
 * `{ seq, status }` on every change and at least every heartbeat; the phone polls it and judges
 * freshness by `seq` advancing on its own clock, so the two clocks never need to agree. A status
 * that does not open under the link's key for the status role is ignored, never trusted.
 */
import { z } from "zod";
import type { ServerStatus } from "../core/contracts.js";
import { open } from "../mailbox/crypto.js";
import { statusAad, type MailboxLink } from "../mailbox/link.js";
import { serverStatusSchema } from "./ui-events.js";
import type { PollTimers } from "./mailbox-transport.js";
import type { BridgeReading } from "./transport-types.js";

/** Interval between GETs of the status object. */
export const STATUS_POLL_MS = 3000;

/**
 * How long the phone waits for `seq` to advance before calling the bridge lost: three of the
 * bridge's 5 s heartbeats, so one slow write or missed poll does not flap the node.
 */
export const STATUS_STALE_MS = 15_000;

const statusPayloadSchema = z.object({ seq: z.number().int().positive(), status: serverStatusSchema });

/** Whether `signal` aborted; a function so checks after an `await` are not narrowed away. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** Reads the sealed status body; null when it does not open for this mailbox or is not a status. */
async function readStatus(link: MailboxLink, body: Uint8Array): Promise<z.infer<typeof statusPayloadSchema> | null> {
  try {
    const parsed = statusPayloadSchema.safeParse(JSON.parse(await open(link.key, statusAad(link.id), body)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Polls `link`'s status URL every {@link STATUS_POLL_MS} until `signal` aborts, calling
 * `onReading` whenever the reading changes (starting with `waiting`). A 404 or 403 (no status
 * written yet), a network error or an unreadable body counts as no news; only `seq` advancing
 * counts as the bridge being there. Does nothing when the link has no status URL.
 */
export function watchBridgeStatus(
  link: MailboxLink,
  onReading: (reading: BridgeReading) => void,
  signal: AbortSignal,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
  timers: PollTimers = globalThis,
  now: () => number = Date.now,
): void {
  const url = link.statusGetUrl;
  if (url === null || signal.aborted) return;
  let seq = 0;
  let status: ServerStatus | null = null;
  let advancedAt = now();
  let reported: string | null = null;
  const report = (reading: BridgeReading): void => {
    const key = JSON.stringify(reading);
    if (key === reported) return;
    reported = key;
    onReading(reading);
  };
  report({ stream: "waiting", status: null });

  const tick = async (): Promise<void> => {
    const res = await fetchFn(url, { cache: "no-store", signal }).catch(() => null);
    if (signal.aborted) return;
    if (res?.ok === true) {
      const payload = await readStatus(link, new Uint8Array(await res.arrayBuffer()));
      if (isAborted(signal)) return;
      if (payload !== null && payload.seq > seq) {
        seq = payload.seq;
        status = payload.status;
        advancedAt = now();
      }
    }
    if (status === null) {
      report({ stream: now() - advancedAt > STATUS_STALE_MS ? "lost" : "waiting", status: null });
    } else {
      report({ stream: now() - advancedAt > STATUS_STALE_MS ? "lost" : "open", status });
    }
  };

  const loop = async (): Promise<void> => {
    while (!signal.aborted) {
      await tick();
      if (isAborted(signal)) return;
      await new Promise<void>((resolve) => {
        const timer = timers.setTimeout(done, STATUS_POLL_MS);
        signal.addEventListener("abort", done, { once: true });
        function done(): void {
          timers.clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        }
      });
    }
  };
  void loop();
}
