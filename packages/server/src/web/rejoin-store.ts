/** Tab-local continuity credentials, bound to a single mailbox page and cleared at call end. */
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

type TabStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Loads only the signed page's own tab entry; it never enumerates credentials on the origin. */
export class RejoinStore {
  readonly #key: string | null;
  readonly #storage: TabStorage | null;
  #entry: RejoinEntry | null = null;

  constructor(storage: TabStorage | null, page: URL, now: () => number = Date.now) {
    const id = /\/calls\/([A-Za-z0-9_-]+)\/index\.html$/.exec(page.pathname)?.[1];
    this.#key = id === undefined ? null : `agentvox.rejoin.${id}`;
    this.#storage = MIRROR_TO_SESSION_STORAGE.enabled ? storage : null;
    if (this.#key === null || page.hash !== "") return;
    try {
      const raw = this.#storage?.getItem(this.#key);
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
