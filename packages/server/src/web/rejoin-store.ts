/**
 * Keeps the current mailbox page's continuity proof and signed routes in the tab. It owns
 * storage isolation and expiration checks. The handshake decides when an attempt commits or ends.
 */
import { z } from "zod";
import { keyTextSchema, rejoinRoutesSchema } from "../mailbox/link.js";

/** Some browsers disable storage; the same call can still reconnect without a reload. */
const MIRROR_TO_SESSION_STORAGE = { enabled: true };

const entrySchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]+$/),
  key: keyTextSchema,
  claim: keyTextSchema,
  routes: rejoinRoutesSchema,
  rejoinUntil: z.number().int().positive(),
  windowMs: z.number().nonnegative(),
  attempt: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
  /** Media can commit while the page is reloading and before it sees the acknowledgement. */
  pending: z.strictObject({ attempt: z.number().int().positive(), claim: keyTextSchema }).optional(),
});

/** Credentials and counters needed to resume this call without the invitation fragment. */
export type RejoinEntry = z.infer<typeof entrySchema>;

type TabStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "length" | "key">;

/** Reserved for tab-local phone credentials, separately from other browser state. */
const REJOIN_STORAGE_PREFIX = "agentvox.rejoin.";

/** Loads only the signed page's own tab entry and removes stale entries for other mailboxes. */
export class RejoinStore {
  readonly #key: string | null;
  readonly #storage: TabStorage | null;
  #entry: RejoinEntry | null = null;

  constructor(storage: TabStorage | null, page: URL, now: () => number = Date.now) {
    const id = /\/calls\/([A-Za-z0-9_-]+)\/index\.html$/.exec(page.pathname)?.[1];
    this.#key = id === undefined ? null : `${REJOIN_STORAGE_PREFIX}${id}`;
    this.#storage = MIRROR_TO_SESSION_STORAGE.enabled ? storage : null;
    if (this.#key === null || this.#storage === null) return;
    try {
      for (let index = this.#storage.length - 1; index >= 0; index--) {
        const key = this.#storage.key(index);
        if (key?.startsWith(REJOIN_STORAGE_PREFIX) === true && key !== this.#key) this.#storage.removeItem(key);
      }
      if (page.hash !== "") return;
      const raw = this.#storage.getItem(this.#key);
      if (raw == null) return;
      const entry = entrySchema.parse(JSON.parse(raw));
      const pinnedPage = new URL(entry.routes.page);
      if (id !== entry.id || page.origin !== pinnedPage.origin || page.pathname !== pinnedPage.pathname ||
        now() >= entry.rejoinUntil || now() >= entry.routes.expiresAt) {
        this.clear();
        return;
      }
      this.#entry = entry;
    } catch {
      this.clear();
    }
  }

  get entry(): RejoinEntry | null {
    return this.#entry;
  }

  /** Updates memory even when the browser denies storage. */
  save(entry: RejoinEntry): void {
    this.#entry = entry;
    if (this.#key === null || entry.windowMs === 0) return;
    try {
      this.#storage?.setItem(this.#key, JSON.stringify(entry));
    } catch {
      // Tab storage can be disabled or full.
    }
  }

  /** Erases the proof and URLs when this page learns the call has ended. */
  clear(): void {
    this.#entry = null;
    if (this.#key === null) return;
    try {
      this.#storage?.removeItem(this.#key);
    } catch {
      // Storage access can disappear along with the document.
    }
  }
}
