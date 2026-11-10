/**
 * A single active HTTP opportunity to display a say outcome in the bound session. This transport
 * owns waiting connections, never waiting notices: text is discarded unless a matching request
 * is open at publication. Snapshot state and replayable command answers have separate owners.
 * @see ../../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */
import type { ServerResponse } from "node:http";
import { sayNoticeRequestSchema, type SayNotice, type SayNoticeOutcome } from "@agtvox/contracts";
import type { BridgeStateStore } from "../bridge/state-store.js";
import { sendJson, type Router } from "./router.js";

/** Internal surface read; this route is not an agent capability or a snapshot mode. */
export const SAY_NOTICE_PATH = "/api/surface/say-notice";
/**
 * How long one request is held. The mod renews it as each ends, so this bounds a straggler
 * request rather than the delivery window; it stays far inside the fallback's 15 s limit.
 */
export const SAY_NOTICE_WAIT_MS = 750;

/** One caller's connection, with no retained text or replay identity. */
interface Waiter {
  readonly sessionId: string;
  readonly res: ServerResponse;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly onClose: () => void;
}

/** A bounded transient transport: the first eligible connection owns the one waiting slot. */
export class SayNotices {
  readonly #store: BridgeStateStore;
  readonly #unsubscribe: () => void;
  #waiter: Waiter | null = null;
  #closed = false;

  constructor(store: BridgeStateStore) {
    this.#store = store;
    this.#unsubscribe = store.subscribe(() => {
      if (this.#waiter !== null && this.#waiter.sessionId !== store.state.session?.id) this.cancel();
    });
  }

  /** Admits only a known bound session, behind the router's normal Host/Origin guards. */
  register(router: Router): void {
    router.on("GET", SAY_NOTICE_PATH, (_req, res, ctx) => {
      res.setHeader("cache-control", "no-store");
      const params = [...ctx.url.searchParams];
      const query = sayNoticeRequestSchema.safeParse(Object.fromEntries(params));
      if (!query.success || params.length !== 1) {
        sendJson(res, 400, { error: "invalid say notice request" });
        return;
      }
      const { sessionId } = query.data;
      if (this.#closed || sessionId !== this.#store.state.session?.id) {
        sendJson(res, 200, { notice: null });
        return;
      }
      if (this.#waiter !== null) {
        sendJson(res, 409, { error: "a say notice request is already active" });
        return;
      }
      const waiter: Waiter = {
        sessionId, res,
        timer: setTimeout(() => { this.#finish(waiter, null); }, SAY_NOTICE_WAIT_MS),
        onClose: () => { this.#finish(waiter, null, false); },
      };
      this.#waiter = waiter;
      res.once("close", waiter.onClose);
      // Headers acknowledge an active connection; only the eventual body carries a notice.
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.flushHeaders();
    });
  }

  /** Publishes once, after an outcome is known, only with exact current-session attribution. */
  publish(call: { readonly sessionId: string | null; readonly text: string }, outcome: SayNoticeOutcome): void {
    const waiter = this.#waiter;
    if (this.#closed || waiter === null) return;
    if (call.sessionId !== waiter.sessionId || call.sessionId !== this.#store.state.session?.id) return;
    this.#finish(waiter, { run: this.#store.run, sessionId: waiter.sessionId, text: call.text, outcome });
  }

  /** Explicit rebinds (even to the same id) invalidate the connection's opportunity to receive. */
  cancel(): void {
    if (this.#waiter !== null) this.#finish(this.#waiter, null);
  }

  /** Shutdown releases its one request and its subscription without saving an outcome. */
  close(): void {
    this.#closed = true;
    this.cancel();
    this.#unsubscribe();
  }

  /** Consumes the slot before answering; a disconnect never leaves a notice for another request. */
  #finish(waiter: Waiter, notice: SayNotice | null, answer = true): void {
    if (this.#waiter !== waiter) return;
    this.#waiter = null;
    clearTimeout(waiter.timer);
    waiter.res.removeListener("close", waiter.onClose);
    if (answer && !waiter.res.destroyed && !waiter.res.writableEnded) {
      waiter.res.end(JSON.stringify({ notice }));
    }
  }
}
