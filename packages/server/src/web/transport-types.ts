/**
 * The shape every page transport shares, kept in a leaf module so `transport.ts` (which picks a
 * transport) and `mailbox-transport.ts` (one kind of transport) need not import each other.
 * `transport.ts` re-exports everything here; page code imports from there.
 */
import type { ServerStatus } from "@agtvox/contracts";
import type { BridgeConnection } from "./bridge-connection.js";

/**
 * What the page uses of its connection to the bridge: start it, stop it, send commands. A
 * structural slice of {@link BridgeConnection}, so a test can stand in for it.
 */
export type BridgeLink = Pick<BridgeConnection, "start" | "stop" | "send">;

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
   * Identity of this page load: the laptop page's surface id on the bridge's socket, and the
   * phone's client id in its sealed offer, so the bridge can tell which page owns the call and
   * notice when that page is gone.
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
  /**
   * The page's connection to the bridge, which carries its state, events and commands; null when
   * the page has no bridge to reach (a remote link's page). Not started until the page starts it.
   */
  readonly bridge: BridgeLink | null;
  /**
   * Watches the bridge from a page that cannot reach it directly (a remote link's page, during its
   * call), reporting each change until `signal` aborts; null when the page has nothing to watch
   * through, the local page included (it has its bridge connection).
   */
  readonly watchBridge: ((onReading: (reading: BridgeReading) => void, signal: AbortSignal) => void) | null;
  /**
   * Tells the bridge this page's call was muted or unmuted here, so the terminal's band follows.
   * Best effort: a report that fails leaves the mute itself in force on this page. Only a remote
   * link's page has one; the local page syncs its mute through its bridge connection instead.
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
