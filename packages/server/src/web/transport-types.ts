/**
 * The shape every page transport shares, kept in a leaf module so `transport.ts` (which picks a
 * transport) and `mailbox-transport.ts` (one kind of transport) need not import each other.
 * `transport.ts` re-exports everything here; page code imports from there.
 */
import type { BridgeState } from "@agtvox/contracts";
import type { BridgeConnection, LinkState } from "./bridge-connection.js";

/**
 * What the page uses of its connection to the bridge: start it, stop it, send commands. A
 * structural slice of {@link BridgeConnection}, so a test can stand in for it.
 */
export type BridgeLink = Pick<BridgeConnection, "start" | "stop" | "send">;
export type LocalBridgeLink = BridgeLink & Pick<BridgeConnection, "canSend">;

/** A call-scoped follower can reconcile a media ending before it abandons its final state. */
export type CallBridgeLink = BridgeLink & {
  /** Bounded, read-only final state, or null if unavailable. Stops following on either result. */
  readonly finish: () => Promise<BridgeState | null>;
};

/** The local page's selection at the start of an attempt. The run scopes the binding generation. */
export interface CallSelection {
  readonly run: string | null;
  readonly bindingGeneration: number | null;
  /** The waiting placement the person picked up or previously authorized. */
  readonly ring?: string;
}

/**
 * Trades this page's SDP offer for the answer that opens the WebRTC call. `clientId` names the
 * page so the bridge can tell which page owns the call. Aborting `signal` abandons the exchange:
 * it stops any network work and rejects with the signal's reason. A local call carries its
 * selection from before microphone permission and negotiation.
 */
export type SdpExchange = (sdp: string, clientId: string, signal: AbortSignal, selection?: CallSelection) => Promise<SdpExchangeAnswer>;

/**
 * An exchange's answer. `claimCall` is present when the call is the page's only once the bridge
 * commits it (a phone through the mailbox): the voice client calls it once its media is up, keeps
 * the microphone silent until it resolves, and treats a rejection as a failed start. It calls
 * `acknowledging` as soon as the bridge may learn the page's media is up, with how long the page
 * must then wait: from then the bridge decides whether the call moves, so the page's own start
 * deadline gives way to that wait.
 */
export interface SdpExchangeAnswer {
  readonly sdp: string;
  readonly claimCall?: (acknowledging: (waitMs: number) => void) => Promise<void>;
}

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
  readonly bridge: LocalBridgeLink | null;
  /**
   * Makes a connection to the bridge for one call, for a page that reaches the bridge only while
   * it holds a call (a remote link's page, through the mailbox): the same {@link BridgeLink}
   * shape plus a bounded final read, carrying confirmed state and the commands the call can send.
   * Not started until the page starts it. Null for the local page, which has {@link bridge}.
   */
  readonly callBridge: ((follower: BridgeFollower) => CallBridgeLink) | null;
}

/** Where a call's connection to the bridge reports what it learns. */
export interface BridgeFollower {
  /** A confirmed state to render: the first, then each newer revision or a new run. */
  readonly onState: (state: BridgeState, rev: number, run: string) => void;
  /** The link changed; called only on a change. */
  readonly onLink: (link: LinkState) => void;
}

/** A fresh id per page load; `crypto.randomUUID` is on every browser the page supports. */
export function newClientId(): string {
  return crypto.randomUUID();
}
