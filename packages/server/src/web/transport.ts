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
 * Either way the offer names the call's user when the page knows one: the local page from its
 * own `?user=`, a remote link's page from the name sealed into its copy when the link was minted.
 *
 * `CONVERSATION_END_PATH`, `VOICE_END_PATH`, `PAGE_FOCUS_PATH` and `MAILBOX_LINK_PATH` mirror the
 * constants in `http/api.ts`, which this browser-side module cannot import (it carries Node
 * types); `transport.test.ts` pins them together so they cannot drift.
 */
import { z } from "zod";
import { decodeLink } from "../mailbox/link.js";
import { mailboxTransport, type PageSeals } from "./mailbox-transport.js";
import { newClientId, type Transport } from "./transport-types.js";

export { newClientId, type SdpExchange, type Transport } from "./transport-types.js";
export type { PageSeals } from "./mailbox-transport.js";

/** The bridge's event stream route. */
export const EVENTS_PATH = "/api/events";
/** Route the local page posts its SDP offer to; the bridge answers with OpenAI's SDP. */
export const SESSION_PATH = "/api/session";
/** Route the page posts to when the user ends the conversation; mirrors `http/api.ts`. */
export const CONVERSATION_END_PATH = "/api/conversation/end";
/** Route the page posts to hang up (also used by the terminal's bar); mirrors `http/api.ts`. */
export const VOICE_END_PATH = "/api/voice/end";
/** Route the page posts its call's mute state `{ muted }` to; mirrors `http/api.ts`. */
export const VOICE_MUTE_PATH = "/api/voice/mute";
/** Route a duplicate tab posts to raise the tab that holds the call; mirrors `http/api.ts`. */
export const PAGE_FOCUS_PATH = "/api/page/focus";
/** Route the local page posts to for a fresh disposable remote link; mirrors `http/api.ts`. */
export const MAILBOX_LINK_PATH = "/api/mailbox/link";

const sessionResponseSchema = z.object({ sdp: z.string().min(1), sessionId: z.string() });
const errorResponseSchema = z.object({ error: z.string() });

/**
 * The local page's SDP exchange: the bridge holds the API key and calls OpenAI itself. The offer
 * names the call's user `userName` when the page has one.
 */
async function bridgeExchange(
  sdp: string,
  clientId: string,
  userName: string | null,
  signal: AbortSignal,
): Promise<{ sdp: string }> {
  const response = await fetch(SESSION_PATH, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(userName === null ? { sdp, clientId } : { sdp, clientId, user: userName }),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const parsedError = errorResponseSchema.safeParse(body);
    throw new Error(parsedError.success ? parsedError.data.error : `Session request failed (${String(response.status)}).`);
  }
  return { sdp: sessionResponseSchema.parse(body).sdp };
}

/**
 * Transport for a page served by the local bridge: everything goes same-origin. `userName` is the
 * call's user from the page's URL (null: none).
 */
export function localTransport(clientId: string = newClientId(), userName: string | null = null): Transport {
  return {
    mode: "local",
    clientId,
    userName,
    exchange: (sdp, cid, signal) => bridgeExchange(sdp, cid, userName, signal),
    eventsUrl: `${EVENTS_PATH}?client=${encodeURIComponent(clientId)}`,
    watchBridge: null,
    reportMute: (muted) => {
      void fetch(VOICE_MUTE_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ muted }),
      }).catch(() => undefined);
    },
    fetch: (path, init) => fetch(path, init),
  };
}

/**
 * Chooses the transport from `location.hash`: the mailbox when the fragment decodes to a remote
 * link, the local bridge otherwise. `seals` is the page copy's sealed `<meta>` content, opened
 * later by the mailbox exchange; `userName` is the user named by the page's own URL, which only
 * the local page uses (a remote link's page takes the name sealed into its copy). Synchronous and
 * offline; the caller strips the fragment from the address bar afterwards so the key does not
 * linger in history.
 */
export function resolveTransport(hash: string, seals: PageSeals, userName: string | null): Transport {
  const ticket = decodeLink(hash);
  return ticket === null ? localTransport(newClientId(), userName) : mailboxTransport(ticket, seals);
}
