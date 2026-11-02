/**
 * Where the companion page sends its traffic, chosen once per page load.
 *
 * The same page is served two ways. Served by the local bridge, it talks same-origin: the SDP
 * exchange is `POST /api/session`, status arrives on the `/api/events` stream, and control
 * requests (hang up, end conversation, raise a tab) are plain `fetch`es. Opened on a phone from a
 * disposable remote link, the page has no bridge to reach at all: the link's fragment (`#m=…`)
 * carries a mailbox, the SDP exchange goes through it, and there is neither a control `fetch`
 * nor an event stream. {@link Transport} makes that difference explicit with nullable members,
 * so every caller has to decide what it does without a bridge.
 *
 * The route constants mirror `http/api.ts`, which this browser-side module cannot import (it
 * carries Node types); `transport.test.ts` pins the two together so they cannot drift.
 */
import { z } from "zod";
import { decodeLink } from "../mailbox/link.js";
import { mailboxTransport } from "./mailbox-transport.js";

/** The bridge's event stream route. */
export const EVENTS_PATH = "/api/events";
/** Route the local page posts its SDP offer to; the bridge answers with OpenAI's SDP. */
export const SESSION_PATH = "/api/session";
/** Route the page posts to when the user ends the conversation; mirrors `http/api.ts`. */
export const CONVERSATION_END_PATH = "/api/conversation/end";
/** Route the page posts to hang up (also used by the terminal's bar); mirrors `http/api.ts`. */
export const VOICE_END_PATH = "/api/voice/end";
/** Route a duplicate tab posts to raise the tab that holds the call; mirrors `http/api.ts`. */
export const PAGE_FOCUS_PATH = "/api/page/focus";
/** Route the local page posts to for a fresh disposable remote link; mirrors `http/api.ts`. */
export const MAILBOX_LINK_PATH = "/api/mailbox/link";

/**
 * Trades this page's SDP offer for the answer that opens the WebRTC call. `clientId` names the
 * page so the bridge can tell which page owns the call.
 */
export type SdpExchange = (sdp: string, clientId: string) => Promise<{ sdp: string }>;

/** Everything about this page load that depends on how the page was served. */
export interface Transport {
  /** `local`: served by the bridge on this machine. `mailbox`: opened from a remote link. */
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

const sessionResponseSchema = z.object({ sdp: z.string().min(1), sessionId: z.string() });
const errorResponseSchema = z.object({ error: z.string() });

/** The local page's SDP exchange: the bridge holds the API key and calls OpenAI itself. */
async function bridgeExchange(sdp: string, clientId: string): Promise<{ sdp: string }> {
  const response = await fetch(SESSION_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sdp, clientId }),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const parsedError = errorResponseSchema.safeParse(body);
    throw new Error(parsedError.success ? parsedError.data.error : `Session request failed (${String(response.status)}).`);
  }
  return { sdp: sessionResponseSchema.parse(body).sdp };
}

/** Transport for a page served by the local bridge: everything goes same-origin. */
export function localTransport(clientId: string = newClientId()): Transport {
  return {
    mode: "local",
    clientId,
    exchange: bridgeExchange,
    eventsUrl: `${EVENTS_PATH}?client=${encodeURIComponent(clientId)}`,
    fetch: (path, init) => fetch(path, init),
  };
}

/**
 * Chooses the transport from `location.hash`: the mailbox when the fragment decodes to a remote
 * link, the local bridge otherwise. Synchronous and offline; the caller strips the fragment from
 * the address bar afterwards so the key does not linger in history.
 */
export function resolveTransport(hash: string): Transport {
  const link = decodeLink(hash);
  return link === null ? localTransport() : mailboxTransport(link);
}
