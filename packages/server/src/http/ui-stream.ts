/**
 * Server-Sent Events broadcaster for the browser companion.
 *
 * The companion page subscribes to `GET /api/events` and receives every {@link UiEvent} the
 * server emits as one JSON `data:` frame. Only state-like events (the latest `status` and the
 * latest `whiteboard`) are remembered and replayed to late subscribers, so a freshly opened or
 * reloaded tab renders the current picture immediately; transient events (`caption`, `log`) are
 * delivered only to the subscribers connected when they happen.
 *
 * The stream is one-way and carries no auth: the server only listens on localhost.
 *
 * @see https://html.spec.whatwg.org/multipage/server-sent-events.html
 */
import type { ServerResponse } from "node:http";
import type { UiEvent } from "../core/contracts.js";
import type { Router } from "./router.js";

/** Path of the event stream the companion page subscribes to. */
export const UI_EVENTS_PATH = "/api/events";

/** Interval between SSE comment frames that keep idle connections (and proxies) alive. */
export const HEARTBEAT_INTERVAL_MS = 15_000;

export interface UiStreamOptions {
  /** Override the heartbeat interval; exists so tests need not wait 15 seconds. */
  readonly heartbeatMs?: number;
}

/** Encodes one UI event as an SSE message frame. */
function frame(event: UiEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/**
 * Fan-out of {@link UiEvent}s to every connected companion page.
 *
 * Responsibilities: own the set of live subscriber responses, replay the latest status and
 * whiteboard to each new subscriber, keep connections alive, and forget subscribers when they
 * disconnect. It never interprets events beyond deciding which ones are replayable.
 */
export class UiStream {
  readonly #heartbeatMs: number;
  readonly #subscribers = new Set<ServerResponse>();
  #latestStatus: UiEvent | null = null;
  #latestWhiteboard: UiEvent | null = null;

  constructor(options: UiStreamOptions = {}) {
    this.#heartbeatMs = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  }

  /** Number of currently connected subscribers (useful for status and tests). */
  get subscriberCount(): number {
    return this.#subscribers.size;
  }

  /** Mounts `GET /api/events` on the shared router. */
  register(router: Router): void {
    router.on("GET", UI_EVENTS_PATH, (req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      // Opening comment flushes headers immediately so EventSource fires `open`.
      res.write(": connected\n\n");
      if (this.#latestStatus) res.write(frame(this.#latestStatus));
      if (this.#latestWhiteboard) res.write(frame(this.#latestWhiteboard));

      this.#subscribers.add(res);
      // A data frame, not an SSE comment: EventSource hides comments from the page, and the
      // page needs to observe the beat to judge stream health.
      const heartbeat = setInterval(() => {
        res.write(frame({ kind: "heartbeat", at: Date.now(), everyMs: this.#heartbeatMs }));
      }, this.#heartbeatMs);
      heartbeat.unref();

      const cleanup = (): void => {
        clearInterval(heartbeat);
        this.#subscribers.delete(res);
      };
      req.on("close", cleanup);
      res.on("close", cleanup);
    });
  }

  /** Sends an event to every subscriber, remembering it first if it is replayable state. */
  broadcast(event: UiEvent): void {
    if (event.kind === "status") this.#latestStatus = event;
    else if (event.kind === "whiteboard") this.#latestWhiteboard = event;

    const payload = frame(event);
    for (const res of this.#subscribers) res.write(payload);
  }

  /** Ends every open stream (used on server shutdown). */
  close(): void {
    for (const res of this.#subscribers) res.end();
    this.#subscribers.clear();
  }
}
