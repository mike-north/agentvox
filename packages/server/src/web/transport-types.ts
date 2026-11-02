/**
 * The shape every page transport shares, kept in a leaf module so `transport.ts` (which picks a
 * transport) and `mailbox-transport.ts` (one kind of transport) need not import each other.
 * `transport.ts` re-exports everything here; page code imports from there.
 */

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
  /** How this page obtains the SDP answer for its call. */
  readonly exchange: SdpExchange;
  /** Same-origin `fetch` to the bridge; null when the page has no bridge to reach. */
  readonly fetch: ((path: string, init?: RequestInit) => Promise<Response>) | null;
  /** URL for the bridge's `EventSource`; null when the page has no bridge to reach. */
  readonly eventsUrl: string | null;
}

/** A fresh id per page load; `crypto.randomUUID` is on every browser the page supports. */
export function newClientId(): string {
  return crypto.randomUUID();
}
