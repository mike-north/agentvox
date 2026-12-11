/**
 * Where the companion page sends its traffic, chosen once per page load.
 *
 * The same page is served two ways. Served by the local bridge, it holds one WebSocket to the
 * bridge (`/api/surface`, see {@link BridgeConnection}) that carries the bridge's state, its
 * events and the page's commands; the SDP exchange is the `call.start` command, whose ack carries
 * the answer. Opened on a phone from a disposable remote link, the page has no bridge to reach at
 * all: the link's fragment (`#m=…`) carries a mailbox, the SDP exchange goes through it, and
 * during its call it follows the bridge and sends its commands through the sealed call-time
 * objects there (`mailbox-connection.ts`). {@link Transport} makes that
 * difference explicit with nullable members, so every caller has to decide what it does without
 * a bridge.
 *
 * Either way the offer names the call's user when the page knows one: the local page from its
 * own `?user=`, a remote link's page from the name sealed into its copy when the link was minted.
 *
 * The HTTP commands route comes from the shared contracts. The WebSocket path mirrors
 * the Node-side route in http/surface-socket.ts, with transport.test.ts checking they agree.
 */
import { SURFACE_COMMANDS_PATH, type CommandEnvelope, type SurfaceIdentity } from "@agtvox/contracts";
import { decodeLink } from "../mailbox/link.js";
import { mailboxTransport, type PageSeals, type PhoneContinuation } from "./mailbox-transport.js";
import { newClientId, type BridgeLink, type LocalBridgeLink, type SdpExchange, type Transport } from "./transport-types.js";

export { newClientId, type BridgeFollower, type BridgeLink, type CallBridgeLink, type LocalBridgeLink, type SdpExchange, type Transport } from "./transport-types.js";
export type { PageSeals } from "./mailbox-transport.js";

/** The bridge's surface WebSocket; mirrors `http/surface-socket.ts`. */
export const SURFACE_SOCKET_PATH = "/api/surface";
/** How the laptop page names itself to the bridge: it holds the call's mic, on this machine. */
export function pageSurface(clientId: string): SurfaceIdentity {
  return { host: "page", role: "media", id: clientId };
}

/** Posts the departing page's hang-up with keepalive so it can outlive the WebSocket. */
export function postPageHangUp(
  clientId: string,
  fetchImpl: (path: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<Response> {
  const command: CommandEnvelope = { type: "command", id: crypto.randomUUID(), name: "call.hangUp", args: {} };
  return fetchImpl(SURFACE_COMMANDS_PATH, {
    method: "POST",
    keepalive: true,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ surface: pageSurface(clientId), command }),
  });
}

/** The bridge's surface socket on the host that served the page. */
export function surfaceSocketUrl(location: { readonly protocol: string; readonly host: string }): string {
  return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${SURFACE_SOCKET_PATH}`;
}

/** What an aborted exchange rejects with: the abort's own reason when it is an error. */
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException("The exchange was aborted.", "AbortError");
}

/**
 * The local page's SDP exchange: the `call.start` command, answered with OpenAI's SDP (the bridge
 * holds the API key and calls OpenAI itself). A refusal rejects with the bridge's message.
 * Aborting abandons the exchange: it rejects at once, ignores the bridge's late answer, and hangs
 * up, which cancels the bridge's set-up so no call is left up that this page will never use.
 * A superseded exchange rejects locally. Once settled, its cleanup cannot hang up the new holder.
 */
function bridgeExchange(bridge: BridgeLink, userName: string | null): SdpExchange {
  return (sdp, _clientId, signal, selection) => {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    const outcome = bridge.send("call.start", {
      sdpOffer: sdp,
      bindingGeneration: selection?.bindingGeneration ?? null,
      ...(selection?.ring === undefined ? {} : { ring: selection.ring }),
      ...(userName === null ? {} : { user: userName }),
    });
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        void bridge.send("call.hangUp", {});
        reject(abortReason(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void outcome.then((settled) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) return;
        if (settled.ok) resolve({ sdp: settled.result.sdpAnswer });
        else reject(new Error(settled.message));
      });
    });
  };
}

/**
 * Transport for a page served by the local bridge: everything goes over `bridge`, its connection
 * to the bridge. `userName` is the call's user from the page's URL (null: none).
 */
export function localTransport(clientId: string, userName: string | null, bridge: LocalBridgeLink): Transport {
  return {
    mode: "local",
    clientId,
    userName,
    exchange: bridgeExchange(bridge, userName),
    bridge,
    callBridge: null,
  };
}

/**
 * Chooses the transport from `location.hash`: the mailbox when the fragment decodes to a remote
 * link, the local bridge otherwise. `seals` is the page copy's sealed `<meta>` content, opened
 * later by the mailbox exchange; `userName` is the user named by the page's own URL, which only
 * the local page uses (a remote link's page takes the name sealed into its copy).
 * `connectBridge` makes the local page's bridge connection for its surface identity; it is not
 * called for a remote link's page. Synchronous and offline (the connection is made, not started);
 * the caller strips the fragment from the address bar afterwards so the key does not linger in
 * history.
 */
export function resolveTransport(
  hash: string,
  seals: PageSeals,
  userName: string | null,
  connectBridge: (surface: SurfaceIdentity) => LocalBridgeLink,
  continuation?: PhoneContinuation,
): Transport {
  const ticket = decodeLink(hash);
  if (ticket !== null) return mailboxTransport(ticket, seals, undefined, undefined, continuation);
  const clientId = newClientId();
  return localTransport(clientId, userName, connectBridge(pageSurface(clientId)));
}
