/**
 * The shape every page transport shares, kept in a leaf module so `transport.ts` (which picks a
 * transport) and `mailbox-transport.ts` (one kind of transport) need not import each other.
 * `transport.ts` re-exports everything here; page code imports from there.
 */

import type { ServerStatus } from "../core/contracts.js";

/**
 * Trades this page's SDP offer for the answer that opens the WebRTC call. `clientId` names the
 * page so the bridge can tell which page owns the call. Aborting `signal` abandons the exchange:
 * it stops any network work and rejects with the signal's reason.
 */
export type SdpExchange = (sdp: string, clientId: string, signal: AbortSignal) => Promise<{ sdp: string }>;

/** Everything about this page load that depends on how the page was served. */
export interface Transport {
  /** `local`: served by the bridge on this machine. `mailbox`: a page served for a remote link. */
  readonly mode: "local" | "mailbox";
  /**
   * Identity of this page load, sent with the SDP offer (and on the event stream when there is
   * one) so the bridge can tell which page owns the call and notice when that page is gone.
   */
  readonly clientId: string;
  /**
   * The call's user named by this page's own URL, which the page also passes on when it mints a
   * remote link; null when it names none, and always null for a remote link's page (its name,
   * if any, is sealed and travels inside its offer).
   */
  readonly userName: string | null;
  /** How this page obtains the SDP answer for its call. */
  readonly exchange: SdpExchange;
  /** Same-origin `fetch` to the bridge; null when the page has no bridge to reach. */
  readonly fetch: ((path: string, init?: RequestInit) => Promise<Response>) | null;
  /** URL for the bridge's `EventSource`; null when the page has no bridge to reach. */
  readonly eventsUrl: string | null;
  /**
   * Watches the bridge from a page that cannot reach it directly (a remote link's page, during its
   * call), reporting each change until `signal` aborts; null when the page has nothing to watch
   * through, the local page included (it has the event stream).
   */
  readonly watchBridge: ((onReading: (reading: BridgeReading) => void, signal: AbortSignal) => void) | null;
  /**
   * Tells the bridge this page's call was muted or unmuted here, so the terminal's band follows.
   * Best effort: a report that fails leaves the mute itself in force on this page. Null when the
   * page has no way to reach the bridge.
   */
  readonly reportMute: ((muted: boolean) => void) | null;
}

/** What a page that cannot reach the bridge directly knows of it; see `mailbox-status.ts`. */
export interface BridgeReading {
  /** `waiting` until a first status arrives; `open` while it keeps advancing; `lost` once it stops. */
  readonly stream: "waiting" | "open" | "lost";
  /** The newest status read, kept when lost so the last known session is still shown. */
  readonly status: ServerStatus | null;
}

/** A fresh id per page load; `crypto.randomUUID` is on every browser the page supports. */
export function newClientId(): string {
  return crypto.randomUUID();
}
