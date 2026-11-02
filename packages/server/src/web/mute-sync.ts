/**
 * Reconciles the page's microphone mute with the call's mute state as the bridge reports it.
 *
 * The page holding the microphone is where muting takes effect: a muted track sends no audio off
 * the device. The bridge keeps the call's mute state so the terminal's band can show and change
 * it. A change made here is reported to the bridge; a change made at the terminal arrives back in
 * the bridge's status, and the page applies it. A status already on its way when this page
 * changed its mute still carries the old value, so after a local change the bridge's value is
 * ignored until it agrees, or until {@link MUTE_SETTLE_MS} has passed (the report was lost, and
 * the bridge's word stands again).
 *
 * DOM-free so the rule is unit tested; `main.ts` feeds it and applies what it returns.
 */

/** How long a local change outranks a bridge status that still disagrees with it. */
export const MUTE_SETTLE_MS = 10_000;

export class MuteSync {
  /** The value this page last set itself and has not yet seen the bridge agree with. */
  #pending: { readonly muted: boolean; readonly at: number } | null = null;

  /** Records a mute or unmute pressed on this page at `now`. */
  local(muted: boolean, now: number): void {
    this.#pending = { muted, at: now };
  }

  /**
   * The bridge reported `bridgeMuted` at `now` while this page shows `pageMuted`. Returns the
   * value the page should switch to, or null to leave it as it is.
   */
  remote(bridgeMuted: boolean, pageMuted: boolean, now: number): boolean | null {
    const pending = this.#pending;
    if (pending !== null) {
      if (bridgeMuted === pending.muted) {
        this.#pending = null;
        return null;
      }
      if (now - pending.at < MUTE_SETTLE_MS) return null;
      this.#pending = null;
    }
    return bridgeMuted === pageMuted ? null : bridgeMuted;
  }

  /** Forgets any pending local change; a new call starts unmuted on both sides. */
  reset(): void {
    this.#pending = null;
  }
}
