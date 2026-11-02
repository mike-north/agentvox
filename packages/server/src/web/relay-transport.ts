/**
 * Where the companion page sends its control traffic.
 *
 * Served by the local bridge, the page talks to the same origin and needs no credential. Served
 * by the hosted relay, every request must carry the session code that identifies the laptop's
 * bridge: API calls send it as a header, the event stream (an `EventSource`, which cannot set
 * headers) as a query parameter. Detection is a probe of `/api/relay`, which only the relay
 * answers; the code comes from the URL the bridge printed (`?code=`), then from session storage,
 * then from a prompt.
 *
 * The header and probe path mirror the relay package's protocol constants; `relay-transport.test.ts`
 * pins them together so the two cannot drift.
 */

export const SESSION_CODE_HEADER = "x-voice-session-code";
export const RELAY_INFO_PATH = "/api/relay";
export const EVENTS_PATH = "/api/events";
/** Route the page posts to when the user ends the conversation; mirrors `http/api.ts`. */
export const CONVERSATION_END_PATH = "/api/conversation/end";
/** Route the page posts to hang up (also used by the terminal's bar); mirrors `http/api.ts`. */
export const VOICE_END_PATH = "/api/voice/end";
/** Route a duplicate tab posts to raise the tab that holds the call; mirrors `http/api.ts`. */
export const PAGE_FOCUS_PATH = "/api/page/focus";
const STORAGE_KEY = "voice-claude.session-code";

export interface Transport {
  readonly mode: "local" | "relay";
  /**
   * Identity of this page load, sent on the event stream and the session request so the
   * bridge can tell which page owns the call and notice when that page is gone.
   */
  readonly clientId: string;
  /** Session code in canonical form when in relay mode. */
  readonly code: string | null;
  /** URL for the `EventSource`. */
  readonly eventsUrl: string;
  /** `fetch` with the session code attached when needed. */
  readonly fetch: (path: string, init?: RequestInit) => Promise<Response>;
}

/** Canonical form of a typed code; null when it cannot be one. Mirrors the relay's normalizer. */
export function normalizeSessionCode(input: string): string | null {
  const cleaned = input.toUpperCase().replace(/[\s-]+/g, "");
  return /^[ABCDEFGHJKLMNPQRSTUVWXYZ2-9]{8}$/.test(cleaned) ? cleaned : null;
}

/** Picks the code from the page URL, then storage; null when neither has a usable one. */
export function rememberedSessionCode(search: string, storage: Pick<Storage, "getItem"> | null): string | null {
  const fromUrl = new URLSearchParams(search).get("code");
  if (fromUrl !== null) {
    const code = normalizeSessionCode(fromUrl);
    if (code !== null) return code;
  }
  try {
    const stored = storage?.getItem(STORAGE_KEY);
    return stored === null || stored === undefined ? null : normalizeSessionCode(stored);
  } catch {
    return null;
  }
}

/** A fresh id per page load; `crypto.randomUUID` is on every browser the page supports. */
export function newClientId(): string {
  return crypto.randomUUID();
}

export function localTransport(clientId: string = newClientId()): Transport {
  return {
    mode: "local",
    code: null,
    clientId,
    eventsUrl: `${EVENTS_PATH}?client=${encodeURIComponent(clientId)}`,
    fetch: (path, init) => fetch(path, init),
  };
}

export function relayTransport(code: string, clientId: string = newClientId()): Transport {
  return {
    mode: "relay",
    code,
    clientId,
    eventsUrl: `${EVENTS_PATH}?code=${encodeURIComponent(code)}&client=${encodeURIComponent(clientId)}`,
    fetch: (path, init) => {
      const headers = new Headers(init?.headers);
      headers.set(SESSION_CODE_HEADER, code);
      return fetch(path, { ...init, headers });
    },
  };
}

/** True when the page was served by the relay rather than the local bridge. */
export async function servedByRelay(fetchFn: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchFn(RELAY_INFO_PATH, { cache: "no-store" });
    if (!res.ok) return false;
    const body: unknown = await res.json();
    return typeof body === "object" && body !== null && (body as { relay?: unknown }).relay === true;
  } catch {
    return false;
  }
}

export interface ResolveOptions {
  readonly search: string;
  readonly storage: Storage | null;
  /** Asks the user for a code; returns null when they cancel. */
  readonly ask: (message: string) => string | null;
  /** Removes `?code=` from the address bar once consumed (`history.replaceState` on the page). */
  readonly stripQuery: () => void;
}

/**
 * Chooses the transport for this page load. In relay mode the code is persisted so a reload
 * (or the browser dropping the query string) does not ask again, and the query string is
 * stripped so the code is not left in the address bar or history. Takes an injected `fetch`
 * only through {@link servedByRelay} so unit tests need no browser globals.
 */
export async function resolveTransport(options: ResolveOptions): Promise<Transport> {
  if (!(await servedByRelay())) return localTransport();
  let code = rememberedSessionCode(options.search, options.storage);
  while (code === null) {
    const typed = options.ask("Enter the session code printed by voice-claude (e.g. ABCD-EFGH):");
    if (typed === null) throw new Error("A session code is required to use the relay.");
    code = normalizeSessionCode(typed);
  }
  try {
    options.storage?.setItem(STORAGE_KEY, code);
  } catch {
    // storage may be unavailable (private mode); the code is still usable for this load
  }
  if (new URLSearchParams(options.search).has("code")) options.stripQuery();
  return relayTransport(code);
}

/** Forgets the stored code so the next load asks again (e.g. after the relay said it is unknown). */
export function forgetSessionCode(storage: Storage | null): void {
  try {
    storage?.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
