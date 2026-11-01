/**
 * In-memory map from session code to the bridge link that owns it.
 *
 * Invariants: a code belongs to at most one live link; a registration expires at `expiresAt`
 * regardless of socket liveness (so a forgotten laptop cannot be reached forever); lookups of
 * expired or unregistered codes fail identically so the relay leaks nothing about which codes
 * exist. Time is injected so expiry is unit-testable.
 */
import { normalizeSessionCode } from "./session-codes.js";

export interface Registration<L> {
  readonly code: string;
  readonly link: L;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
}

export type RegisterResult<L> =
  | { readonly ok: true; readonly registration: Registration<L> }
  | { readonly ok: false; readonly reason: "invalid-code" | "code-in-use" };

export interface SessionRegistryOptions {
  /** How long a registration lives after the bridge connects. */
  readonly ttlMs: number;
  readonly now?: () => number;
}

export class SessionRegistry<L> {
  readonly #entries = new Map<string, Registration<L>>();
  readonly #ttlMs: number;
  readonly #now: () => number;

  constructor(options: SessionRegistryOptions) {
    this.#ttlMs = options.ttlMs;
    this.#now = options.now ?? Date.now;
  }

  register(rawCode: string, link: L): RegisterResult<L> {
    const code = normalizeSessionCode(rawCode);
    if (code === null) return { ok: false, reason: "invalid-code" };
    const existing = this.#entries.get(code);
    if (existing && !this.#expired(existing)) return { ok: false, reason: "code-in-use" };
    const registration: Registration<L> = { code, link, expiresAt: this.#now() + this.#ttlMs };
    this.#entries.set(code, registration);
    return { ok: true, registration };
  }

  /** Returns the live registration for a user-typed code, or null (unknown, expired, malformed). */
  lookup(rawCode: string): Registration<L> | null {
    const code = normalizeSessionCode(rawCode);
    if (code === null) return null;
    const entry = this.#entries.get(code);
    if (!entry) return null;
    if (this.#expired(entry)) {
      this.#entries.delete(code);
      return null;
    }
    return entry;
  }

  /** Removes the registration only if `link` still owns it (a newer bridge may have reused the code). */
  unregister(code: string, link: L): boolean {
    const entry = this.#entries.get(code);
    if (!entry || entry.link !== link) return false;
    this.#entries.delete(code);
    return true;
  }

  /** Drops expired entries; returns the links that were evicted so the caller can close them. */
  sweep(): L[] {
    const evicted: L[] = [];
    for (const [code, entry] of this.#entries) {
      if (this.#expired(entry)) {
        this.#entries.delete(code);
        evicted.push(entry.link);
      }
    }
    return evicted;
  }

  get size(): number {
    return this.#entries.size;
  }

  #expired(entry: Registration<L>): boolean {
    return entry.expiresAt <= this.#now();
  }
}
