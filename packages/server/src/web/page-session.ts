/**
 * The companion page's session decisions, apart from the DOM so they can be unit tested: whether
 * a page that just loaded starts its call or defers to another tab that holds it, when a deferring
 * tab takes the call over or closes, when the page's own call must end because the bridge under
 * it restarted or ended the call, and what leaving the page tells the bridge.
 *
 * It decides; it does nothing. `main.ts` feeds it what happens ({@link PageSessionInput}) and
 * carries out the {@link PageSessionEffect}s it returns, in order. It owns no timers: the caller
 * reports "no state yet" when its own wait runs out, and passes a clock for the handover window.
 *
 * Rules:
 *  - One tab per call. A page served by the bridge waits for its first bridge state before
 *    starting anything: a call that is not idle there belongs to another tab, so this one defers
 *    (`show-duplicate`); otherwise it starts its call if it was opened to autostart. If no state
 *    arrives in time, an autostart goes ahead anyway. A call this page itself started before any
 *    state arrived is its own, not another tab's.
 *  - A page opened from a remote link has no bridge to ask: it starts its call on load, unless its
 *    one-shot link is already spent. During its call, mailbox state can end its media but never
 *    starts another call.
 *  - A deferring tab whose other call ends within the handover window is a reload taking over
 *    (the old page's hang-up was still in flight), so it becomes the active tab and autostarts;
 *    after the window, the call simply ended elsewhere and the tab closes.
 *  - A call placed from a session (`call.placement` waiting) is started by the active local page
 *    that sees it with no call of its own, on its first state or any later one: that is how
 *    pressing Call in a session reaches an open page. Each placement is started at most once, so
 *    a start that failed (a refused microphone) is not retried behind the person's back.
 *  - A state from a different bridge run means the bridge restarted. The new bridge knows nothing
 *    of this page's call, so a call this page had up ends.
 *  - A confirmed bridge ending applies to this page only while it carries that call. An ending
 *    phase is intentional; a final idle state releases media immediately, with the drop reason
 *    if one exists. A fresh page keeps its Start call action after someone else's dropped call.
 *  - A phone's media loss is tentative until a bounded final mailbox read can distinguish a
 *    requested ending from a drop. Media is released first; unavailable final state keeps the
 *    genuine-loss fallback, without reconnecting or replaying anything.
 *  - The last bridge drop follows the bridge's notice lifetime. Its removal clears any copied
 *    page notice before a new explicit placement can start another call.
 *  - Leaving the page while its call is up tells the bridge to hang up.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 16)
 */
import type { BridgeState, CallDropReason } from "@agtvox/contracts";

/** How long after deferring a tab treats the other call's end as a reload's handover. */
export const HANDOVER_MS = 3_000;

/** The message a deferring tab closes with once the other tab's call has ended. */
export const CALL_ENDED_IN_OTHER_TAB = "The call ended in the other tab. You can close this tab.";

/** Where this page's own call is, as its voice client reports it. */
export type LocalCallPhase = "idle" | "connecting" | "live";

/** Something that happened to the page. */
export type PageSessionInput =
  /** The page loaded: opened to autostart, from a remote link, with that link already spent. */
  | { readonly type: "loaded"; readonly autostart: boolean; readonly remote: boolean; readonly linkSpent: boolean }
  /** The bridge's state, from the bridge run `run`. */
  | { readonly type: "state"; readonly run: string; readonly state: BridgeState }
  /** The wait for a first state ran out (or the bridge could not be asked). */
  | { readonly type: "no-state-yet" }
  /** This page's own call changed phase. */
  | { readonly type: "local-call"; readonly phase: LocalCallPhase }
  /** A media-plane loss is tentative on the phone until its final bridge state can be read. */
  | { readonly type: "media-dropped"; readonly reason: CallDropReason }
  /** The bounded final read completed; null means the media fallback remains all we know. */
  | { readonly type: "final-call-state"; readonly state: BridgeState | null; readonly fallback: CallDropReason }
  /** The page is being left: closed, navigated away from or reloaded. */
  | { readonly type: "pagehide" };

/** Something the page must do. */
export type PageSessionEffect =
  | { readonly kind: "start-call" }
  /** Another tab holds the call: show that, and start nothing. */
  | { readonly kind: "show-duplicate" }
  /** Stop deferring: this tab is the active one again. */
  | { readonly kind: "leave-duplicate" }
  /** The page has no further purpose: show `message` and close the tab. */
  | { readonly kind: "close-tab"; readonly message: string }
  /** End this page's call, which the bridge no longer carries. */
  | { readonly kind: "end-local-call"; readonly why: "bridge-restarted" }
  /** The bridge is intentionally ending the call: begin the media client's normal close. */
  | { readonly kind: "end-call" }
  /** The bridge already ended this call: stop local media without another close handshake. */
  | { readonly kind: "release-call"; readonly dropped: CallDropReason | null }
  /** Keep only the call's read-only follower until its bounded final state read completes. */
  | { readonly kind: "finish-call"; readonly fallback: CallDropReason }
  /** An explicit bridge action cleared the last drop; discard its copied page notice too. */
  | { readonly kind: "clear-call-drop" }
  /** Tell the bridge to hang up this page's call, by a request that outlives the page. */
  | { readonly kind: "send-hang-up" };

/** The decision maker for one page load. */
export class PageSession {
  readonly #now: () => number;
  readonly #handoverMs: number;
  #autostart = false;
  #remote = false;
  /** Whether the first-state decision (start, defer or wait) has been taken. */
  #decided = false;
  /** When this tab started deferring to another; null while it is the active tab. */
  #duplicateSince: number | null = null;
  /** The bridge run the last state came from; null before the first state. */
  #run: string | null = null;
  #localCall: LocalCallPhase = "idle";
  /** This media attempt has reached the bridge, so a bridge ending applies to it. */
  #callAcknowledged = false;
  /** Whether the last bridge state carried a drop, including before this page held any call. */
  #bridgeDropped = false;
  /** A phone media observation that must not outrank a final authenticated bridge ending. */
  #pendingMediaDrop: CallDropReason | null = null;
  /** The placements this page has started a call for, by id. */
  readonly #placementsTaken = new Set<string>();

  constructor(opts: { now: () => number; handoverMs?: number }) {
    this.#now = opts.now;
    this.#handoverMs = opts.handoverMs ?? HANDOVER_MS;
  }

  /** Records `input` and returns what the page must do about it, in order. */
  handle(input: PageSessionInput): PageSessionEffect[] {
    switch (input.type) {
      case "loaded":
        return this.#loaded(input.autostart, input.remote, input.linkSpent);
      case "state":
        return this.#state(input.run, input.state);
      case "no-state-yet":
        return this.#noStateYet();
      case "local-call":
        this.#localCall = input.phase;
        if (input.phase === "connecting" || input.phase === "idle") this.#callAcknowledged = false;
        if (input.phase === "live") this.#callAcknowledged = true;
        if (input.phase === "connecting") this.#pendingMediaDrop = null;
        if (input.phase === "idle" && this.#pendingMediaDrop !== null) {
          const fallback = this.#pendingMediaDrop;
          this.#pendingMediaDrop = null;
          return [{ kind: "finish-call", fallback }];
        }
        return [];
      case "media-dropped":
        if (this.#remote) this.#pendingMediaDrop = input.reason;
        return [];
      case "final-call-state": {
        const final = input.state;
        const terminal = final !== null && (final.call.phase === "idle" || final.call.phase === "ending");
        const dropped = terminal ? final.call.dropped ?? null : input.fallback;
        return dropped === null
          ? [{ kind: "clear-call-drop" }, { kind: "close-tab", message: "You can close this tab." }]
          : [{ kind: "release-call", dropped }];
      }
      case "pagehide":
        return !this.#remote && this.#localCall !== "idle" ? [{ kind: "send-hang-up" }] : [];
    }
  }

  #loaded(autostart: boolean, remote: boolean, linkSpent: boolean): PageSessionEffect[] {
    this.#autostart = autostart;
    this.#remote = remote;
    if (!remote) return [];
    this.#decided = true;
    return linkSpent ? [] : [{ kind: "start-call" }];
  }

  #state(run: string, state: BridgeState): PageSessionEffect[] {
    const restarted = this.#run !== null && run !== this.#run;
    this.#run = run;
    if (restarted && this.#localCall !== "idle") return [{ kind: "end-local-call", why: "bridge-restarted" }];

    const clearDrop: PageSessionEffect[] = this.#bridgeDropped && state.call.dropped === undefined
      ? [{ kind: "clear-call-drop" }] : [];
    this.#bridgeDropped = state.call.dropped !== undefined;
    if (this.#localCall !== "idle" && (state.call.phase === "connecting" || state.call.phase === "live")) {
      this.#callAcknowledged = true;
    }
    if (this.#localCall !== "idle" && this.#callAcknowledged) {
      if (state.call.dropped !== undefined) return [...clearDrop, { kind: "release-call", dropped: state.call.dropped }];
      if (state.call.phase === "ending") return [...clearDrop, { kind: "end-call" }];
      if (state.call.phase === "idle" && state.call.placement === null) return [...clearDrop, { kind: "release-call", dropped: null }];
    }
    return [...clearDrop, ...(this.#remote ? [] : this.#localState(state))];
  }

  /** Starting and deferring are local-page decisions; a phone's link already chose its call. */
  #localState(state: BridgeState): PageSessionEffect[] {
    const otherCallUp = state.call.phase !== "idle";
    const placed = this.#newPlacement(state);
    if (!this.#decided) {
      this.#decided = true;
      if (this.#localCall !== "idle") return [];
      if (otherCallUp) {
        this.#duplicateSince = this.#now();
        return [{ kind: "show-duplicate" }];
      }
      // Taken even under autostart, so the same placement does not start a second call later.
      const takesPlacement = this.#take(placed);
      return this.#autostart || takesPlacement ? [{ kind: "start-call" }] : [];
    }

    if (this.#duplicateSince !== null && !otherCallUp) {
      const handover = this.#now() - this.#duplicateSince < this.#handoverMs;
      this.#duplicateSince = null;
      if (this.#take(placed)) return [{ kind: "leave-duplicate" }, { kind: "start-call" }];
      if (handover) return this.#autostart ? [{ kind: "leave-duplicate" }, { kind: "start-call" }] : [{ kind: "leave-duplicate" }];
      return [{ kind: "leave-duplicate" }, { kind: "close-tab", message: CALL_ENDED_IN_OTHER_TAB }];
    }
    if (this.#duplicateSince === null && this.#localCall === "idle" && this.#take(placed)) return [{ kind: "start-call" }];
    return [];
  }

  /** The id of a waiting placement in `state` this page has not started a call for; null when none. */
  #newPlacement(state: BridgeState): string | null {
    const placement = state.call.placement;
    if (placement?.status !== "waiting" || this.#placementsTaken.has(placement.id)) return null;
    return placement.id;
  }

  /** Records that this page starts the call for placement `id`; false when there is none to start. */
  #take(id: string | null): boolean {
    if (id === null) return false;
    this.#placementsTaken.add(id);
    return true;
  }

  #noStateYet(): PageSessionEffect[] {
    if (this.#decided) return [];
    this.#decided = true;
    return this.#autostart && this.#localCall === "idle" ? [{ kind: "start-call" }] : [];
  }
}
