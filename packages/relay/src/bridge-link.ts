/**
 * One connected bridge, as the relay sees it: a sink for outbound frames plus the bookkeeping
 * that turns the asynchronous request/response frames into promises, and the set of pages
 * currently subscribed to its events. Transport-agnostic: the WebSocket layer calls
 * {@link BridgeLink.receive} with parsed frames and supplies `send`.
 */
import { randomUUID } from "node:crypto";
import type { BridgeToRelayMessage, ForwardedRequest, ForwardedResponse, RelayToBridgeMessage } from "./protocol.js";

export interface ForwardResult {
  readonly status: number;
  readonly body: unknown;
}

export type EventSubscriber = (event: unknown) => void;

export interface BridgeLinkOptions {
  readonly send: (message: RelayToBridgeMessage) => void;
  /** Milliseconds before a forwarded request fails with 504. */
  readonly requestTimeoutMs: number;
  readonly setTimeoutFn?: typeof setTimeout;
  readonly clearTimeoutFn?: typeof clearTimeout;
}

interface Pending {
  readonly resolve: (result: ForwardResult) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class BridgeLink {
  readonly #send: (message: RelayToBridgeMessage) => void;
  readonly #timeoutMs: number;
  readonly #setTimeout: typeof setTimeout;
  readonly #clearTimeout: typeof clearTimeout;
  readonly #pending = new Map<string, Pending>();
  readonly #subscribers = new Set<EventSubscriber>();
  /** Latest event per `retain` key, replayed to late subscribers in insertion order. */
  readonly #retained = new Map<string, unknown>();
  #closed = false;

  constructor(options: BridgeLinkOptions) {
    this.#send = options.send;
    this.#timeoutMs = options.requestTimeoutMs;
    this.#setTimeout = options.setTimeoutFn ?? setTimeout;
    this.#clearTimeout = options.clearTimeoutFn ?? clearTimeout;
  }

  /** Forward a page request; resolves with the bridge's answer, 504 on timeout, 502 if the link closed. */
  forward(method: ForwardedRequest["method"], path: string, body: unknown): Promise<ForwardResult> {
    if (this.#closed) return Promise.resolve({ status: 502, body: { error: "bridge disconnected" } });
    const id = randomUUID();
    return new Promise<ForwardResult>((resolve) => {
      const timer = this.#setTimeout(() => {
        this.#pending.delete(id);
        resolve({ status: 504, body: { error: "bridge did not answer in time" } });
      }, this.#timeoutMs);
      this.#pending.set(id, { resolve, timer });
      this.#send({ type: "request", id, method, path, body });
    });
  }

  /** Adds a subscriber; retained state events are delivered to it immediately. */
  subscribe(subscriber: EventSubscriber): () => void {
    for (const event of this.#retained.values()) subscriber(event);
    this.#subscribers.add(subscriber);
    return () => {
      this.#subscribers.delete(subscriber);
    };
  }

  get subscriberCount(): number {
    return this.#subscribers.size;
  }

  /** Feed a frame received from the bridge. `hello` is handled by the connection layer and ignored here. */
  receive(message: BridgeToRelayMessage): void {
    switch (message.type) {
      case "response":
        this.#settle(message);
        return;
      case "event":
        if (message.retain !== undefined) {
          this.#retained.delete(message.retain);
          this.#retained.set(message.retain, message.event);
        }
        for (const s of this.#subscribers) s(message.event);
        return;
      case "hello":
        return;
    }
  }

  /** Fail every in-flight request and drop subscribers. Idempotent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const [id, p] of this.#pending) {
      this.#clearTimeout(p.timer);
      this.#pending.delete(id);
      p.resolve({ status: 502, body: { error: "bridge disconnected" } });
    }
    this.#subscribers.clear();
  }

  get closed(): boolean {
    return this.#closed;
  }

  #settle(message: ForwardedResponse): void {
    const p = this.#pending.get(message.id);
    if (!p) return;
    this.#pending.delete(message.id);
    this.#clearTimeout(p.timer);
    p.resolve({ status: message.status, body: message.body });
  }
}
