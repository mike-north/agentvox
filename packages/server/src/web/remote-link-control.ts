/**
 * The page's remote-link control: which link this page minted, and when it mints another.
 *
 * The bridge's state names the pending link by id and expiry but never the link itself (its
 * fragment is the key), so only the page that minted a link can show it. This module keeps that
 * link and decides when to mint:
 *
 *  - opening the card is taken as wanting a link, so `ensureLink` mints one unless this page
 *    already holds a live one (reopening reuses it) or minting is refused (`canMint` false);
 *  - a link pending from before this page loaded is not held here, so it counts as none and is
 *    replaced (the bridge's mint replaces any pending link);
 *  - `replaceLink` is the explicit "New link" press and mints even when a link is held;
 *  - at most one mint is in flight, so a double click cannot mint twice;
 *  - a failed mint is reported once and never retried.
 *
 * DOM-free: the page supplies the command sender and renders from `link` and `minting`.
 */

/** A link as the bridge's `remoteLink.mint` returns it. */
export interface MintedRemoteLink {
  readonly id: string;
  readonly link: string;
  readonly expiresAt: string;
}

/** What one mint came to. */
export type MintOutcome =
  | { readonly ok: true; readonly result: MintedRemoteLink }
  | { readonly ok: false; readonly message: string };

export interface RemoteLinkControlDeps {
  /** Sends `remoteLink.mint` to the bridge. */
  readonly mint: () => Promise<MintOutcome>;
  /** Whether the bridge would accept a mint right now. */
  readonly canMint: () => boolean;
  /** The held link, or the in-flight flag, changed. */
  readonly onChange: () => void;
  /** A mint failed; `message` is the bridge's reason. */
  readonly onFailure: (message: string) => void;
}

export class RemoteLinkControl {
  readonly #deps: RemoteLinkControlDeps;
  #link: MintedRemoteLink | null = null;
  #minting = false;

  constructor(deps: RemoteLinkControlDeps) {
    this.#deps = deps;
  }

  /** The link this page minted and the bridge still shows as pending; null when there is none. */
  get link(): MintedRemoteLink | null {
    return this.#link;
  }

  /** Whether a mint is in flight. */
  get minting(): boolean {
    return this.#minting;
  }

  /**
   * Feeds the bridge's pending link id (null when none). A held link the bridge no longer shows
   * as pending was used, expired or replaced, so it is dropped.
   */
  observePending(pendingId: string | null): void {
    if (this.#link !== null && pendingId !== this.#link.id) this.#link = null;
  }

  /** The card opened: mint unless this page already holds a live link. */
  ensureLink(): Promise<void> {
    return this.#link === null ? this.#mint() : Promise.resolve();
  }

  /** The "New link" press: mint even when a link is held. */
  replaceLink(): Promise<void> {
    return this.#mint();
  }

  async #mint(): Promise<void> {
    if (this.#minting || !this.#deps.canMint()) return;
    this.#minting = true;
    this.#deps.onChange();
    try {
      const outcome = await this.#deps.mint();
      if (outcome.ok) this.#link = outcome.result;
      else this.#deps.onFailure(outcome.message);
    } finally {
      this.#minting = false;
      this.#deps.onChange();
    }
  }
}
