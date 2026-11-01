/**
 * Bridge side of the hosted relay (`voice-claude --relay wss://…`).
 *
 * Opens one outbound WebSocket to the relay, claims a session code, and then
 *  - answers the page requests the relay forwards (`/api/session`, `/api/state`) through an
 *    injected handler, so the relay never needs the OpenAI key or any inbound port, and
 *  - pushes UI events to the relay for fan-out to pages.
 *
 * The local listener is untouched: this is purely additive. The code is generated here, printed
 * by the CLI and shown on the local page; it lives as long as this process (reconnects reuse it)
 * or until the relay's own expiry. Reconnects back off exponentially and never give up, because
 * the laptop sleeping is the normal case, not an error.
 */
import {
  generateSessionCode,
  isRelayToBridgeMessage,
  type BridgeToRelayMessage,
  type ForwardedRequest,
  type RelayWelcome,
} from "@voice-claude/relay";
import WebSocket from "ws";

/** Answer to one forwarded page request. */
export interface RelayResponse {
  readonly status: number;
  readonly body: unknown;
}

export type RelayRequestHandler = (request: {
  readonly method: ForwardedRequest["method"];
  readonly path: string;
  readonly body: unknown;
}) => Promise<RelayResponse>;

/** What the rest of the bridge wants to know about the relay link, for status display. */
export interface RelayInfo {
  /** The code to type on the remote page (canonical, undashed). */
  readonly code: string;
  /** Page URL including the code; null until the relay has welcomed us. */
  readonly pageUrl: string | null;
  readonly connected: boolean;
}

export interface RelayClientOptions {
  /** `ws://` or `wss://` URL of the relay's bridge endpoint, e.g. `wss://voice.example.com/bridge`. */
  readonly url: string;
  readonly handle: RelayRequestHandler;
  readonly onInfoChanged?: (info: RelayInfo) => void;
  readonly log?: (level: "info" | "warn" | "error", message: string) => void;
  /** Override for tests; defaults to a fresh random code. */
  readonly code?: string;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** WebSocket constructor, injectable for tests. */
  readonly WebSocketImpl?: typeof WebSocket;
}

export class RelayClient {
  readonly #opts: RelayClientOptions;
  readonly #code: string;
  #ws: WebSocket | null = null;
  #welcome: RelayWelcome | null = null;
  #stopped = false;
  #backoffMs: number;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: RelayClientOptions) {
    this.#opts = opts;
    this.#code = opts.code ?? generateSessionCode();
    this.#backoffMs = opts.initialBackoffMs ?? 1000;
  }

  get code(): string {
    return this.#code;
  }

  info(): RelayInfo {
    return { code: this.#code, pageUrl: this.#welcome?.pageUrl ?? null, connected: this.#welcome !== null };
  }

  /** Connects (and keeps reconnecting). Resolves after the first welcome or rejection; never throws later. */
  start(): Promise<RelayWelcome> {
    return new Promise((resolve, reject) => {
      this.#connect({ resolve, reject });
    });
  }

  /** Pushes a UI event to every attached page; silently dropped while disconnected. */
  publish(event: unknown, retain?: string): void {
    this.#send(retain === undefined ? { type: "event", event } : { type: "event", event, retain });
  }

  stop(): void {
    this.#stopped = true;
    if (this.#retryTimer !== null) clearTimeout(this.#retryTimer);
    this.#ws?.close(1000, "bridge shutting down");
    this.#ws = null;
    this.#setWelcome(null);
  }

  #connect(first: { resolve: (w: RelayWelcome) => void; reject: (e: Error) => void } | null): void {
    if (this.#stopped) return;
    const Impl = this.#opts.WebSocketImpl ?? WebSocket;
    const ws = new Impl(this.#opts.url);
    this.#ws = ws;
    let settled = first === null;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "hello", role: "bridge", code: this.#code } satisfies BridgeToRelayMessage));
    });
    ws.on("message", (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToString(data));
      } catch {
        this.#log("warn", "relay sent a malformed frame");
        return;
      }
      if (!isRelayToBridgeMessage(parsed)) {
        this.#log("warn", "relay sent an unknown frame");
        return;
      }
      switch (parsed.type) {
        case "welcome":
          this.#backoffMs = this.#opts.initialBackoffMs ?? 1000;
          this.#setWelcome(parsed);
          this.#log("info", `relay accepted session code ${this.#code}; page: ${parsed.pageUrl}`);
          settle(() => first?.resolve(parsed));
          return;
        case "rejected": {
          const error = new Error(`relay rejected this bridge: ${parsed.reason}`);
          this.#log("error", error.message);
          // A rejection is final for this code; retrying would only repeat it.
          this.#stopped = true;
          settle(() => first?.reject(error));
          return;
        }
        case "request":
          void this.#answer(parsed);
          return;
      }
    });
    ws.on("close", () => {
      if (this.#ws === ws) this.#ws = null;
      this.#setWelcome(null);
      if (this.#stopped) return;
      this.#log("warn", `relay link closed; retrying in ${String(this.#backoffMs)} ms`);
      this.#retryTimer = setTimeout(() => {
        this.#connect(null);
      }, this.#backoffMs);
      this.#backoffMs = Math.min(this.#backoffMs * 2, this.#opts.maxBackoffMs ?? 30_000);
    });
    ws.on("error", (err) => {
      this.#log("warn", `relay socket error: ${err.message}`);
      settle(() => first?.reject(err));
      // "close" follows and schedules the retry.
    });
  }

  async #answer(request: ForwardedRequest): Promise<void> {
    let response: RelayResponse;
    try {
      response = await this.#opts.handle({ method: request.method, path: request.path, body: request.body });
    } catch (err) {
      response = { status: 500, body: { error: err instanceof Error ? err.message : String(err) } };
    }
    this.#send({ type: "response", id: request.id, status: response.status, body: response.body });
  }

  #send(message: BridgeToRelayMessage): void {
    const ws = this.#ws;
    if (ws?.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(message));
  }

  #setWelcome(welcome: RelayWelcome | null): void {
    const changed = (this.#welcome === null) !== (welcome === null);
    this.#welcome = welcome;
    if (changed) this.#opts.onInfoChanged?.(this.info());
  }

  #log(level: "info" | "warn" | "error", message: string): void {
    this.#opts.log?.(level, message);
  }
}

function rawDataToString(data: WebSocket.RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}
