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
 *    (`show-duplicate`); otherwise it offers pickup for an incoming ring or starts a direct Call
 *    placement once. Opening a local page alone leaves media idle. A call this
 *    page itself started before any state arrived is its own, not another tab's.
 *  - A page opened from a remote link has no bridge to ask: it starts on load when the invitation explicitly allows it and the one-shot link is usable. During its call, mailbox state can end its media but never
 *    starts another call.
 *  - A deferring tab becomes active when the other tab's setup ends before it goes live.
 *    If the other call went live, an end within the handover window is treated as a reload;
 *    after the window, the tab shows that the call ended elsewhere and closes.
 *  - A ring lets a deferring tab return to its start screen when the other call is gone.
 *    The local page starts capture only from its Start call control.
 *  - A state from a different bridge run means the bridge restarted. The new bridge knows nothing
 *    of this page's call, so a call this page had up ends.
 *  - A confirmed bridge ending applies to this page only while it carries that call. A detailed
 *    ending broadcast is ignored by fresh and duplicate pages; an ending phase is intentional;
 *    a final idle state releases media immediately, with the drop reason if one exists. A fresh
 *    page keeps its Start call action after someone else's dropped call.
 *  - A phone's media loss is tentative until a bounded final mailbox read can distinguish a
 *    requested ending from a drop. Media is released first; unavailable final state keeps the
 *    genuine-loss fallback, without reconnecting or replaying anything.
 *  - A local media-only loss retains its owned run/revision after media stops. Only a newer
 *    same-run snapshot can replace it with an ordinary ending or a move to the phone. Fresh
 *    pages and newer explicit attempts never inherit that ownership. Retired/stale snapshots
 *    cannot redraw or terminate the newer attempt.
 *  - The last bridge drop follows the bridge's notice lifetime. Its removal clears any copied
 *    page notice before a new explicit placement can start another call.
 *  - Leaving the page while its call is up tells the bridge to hang up.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 16)
 */
import type { BridgeState, CallDropReason, ReceivedCallEndedBy } from "@agtvox/contracts";

/** How long after deferring a tab treats the other call's end as a reload's handover. */
export const HANDOVER_MS = 3_000;

/** The message a deferring tab closes with once the other tab's call has ended. */
export const CALL_ENDED_IN_OTHER_TAB = "The call ended in the other tab. You can close this tab.";

/** Where this page's own call is, as its voice client reports it. */
export type LocalCallPhase = "idle" | "connecting" | "live";

/** Something that happened to the page. */
export type PageSessionInput =
  /** The page loaded: from a remote link or not, with that link already spent or not. */
  | { readonly type: "loaded"; readonly remote: boolean; readonly linkSpent: boolean; readonly startOnOpen?: boolean }
  /** A full confirmed snapshot; revisions order state only within its bridge run. */
  | { readonly type: "state"; readonly run: string; readonly rev: number; readonly state: BridgeState }
  /** The wait for a first state ran out (or the bridge could not be asked). */
  | { readonly type: "no-state-yet" }
  /** This page's own call changed phase. */
  | { readonly type: "local-call"; readonly phase: LocalCallPhase }
  /** The laptop's own offer was accepted, with the latest confirmed bridge state. */
  | { readonly type: "local-start-acknowledged"; readonly state: BridgeState | null }
  /** A media-plane loss is tentative on the phone until its final bridge state can be read. */
  | { readonly type: "media-dropped"; readonly reason: CallDropReason }
  /** The bridge ended a call and named its source; it applies only to this page's acknowledged call. */
  | { readonly type: "call-ended"; readonly by: ReceivedCallEndedBy }
  /** The bounded final read completed; null means the media fallback remains all we know. */
  | { readonly type: "final-call-state"; readonly state: BridgeState | null; readonly fallback: CallDropReason }
  /** An authoritative ending was rendered; a later generic snapshot must not downgrade it. */
  | { readonly type: "confirmed-ending" }
  /** The page is being left: closed, navigated away from or reloaded. */
  | { readonly type: "pagehide" };

/** Something the page must do. */
export type PageSessionEffect =
  /** A usable invitation requested through a human entry point starts on open. */
  | { readonly kind: "start-phone-call" }
  /** Carries the authorized placement ID through to the companion's offer. */
  | { readonly kind: "start-placed-call"; readonly id: string }
  /** Another tab holds the call: show that, and start nothing. */
  | { readonly kind: "show-duplicate" }
  /** Stop deferring: this tab is the active one again. */
  | { readonly kind: "leave-duplicate" }
  /** The page has no further purpose: show `message` and close the tab. */
  | { readonly kind: "close-tab"; readonly message: string }
  /** End this page's call, which the bridge no longer carries. */
  | { readonly kind: "end-local-call"; readonly why: "bridge-restarted" | "moved-to-phone" }
  /** The bridge is intentionally ending the call: begin the media client's normal close. */
  | { readonly kind: "end-call" }
  /** The bridge ended this page's call: render its source and close this page. */
  | { readonly kind: "call-ended"; readonly by: ReceivedCallEndedBy }
  /** The bridge already ended this call: stop local media without another close handshake. */
  | { readonly kind: "release-call"; readonly dropped: CallDropReason | null }
  /** Keep only the call's read-only follower until its bounded final state read completes. */
  | { readonly kind: "finish-call"; readonly fallback: CallDropReason }
  /** An explicit bridge action cleared the last drop; discard its copied page notice too. */
  | { readonly kind: "clear-call-drop" }
  /** Tell the bridge to hang up this page's call, by a request that outlives the page. */
  | { readonly kind: "send-hang-up" };

/** The last bridge state that was known to carry this page's own laptop media attempt. */
interface OwnedLocalCall {
  readonly run: string;
  readonly rev: number;
}

/** The decision maker for one page load. */
export class PageSession {
  readonly #now: () => number;
  readonly #handoverMs: number;
  #remote = false;
  /** Whether the first-state decision (start, defer or wait) has been taken. */
  #decided = false;
  /** When this tab started deferring to another; null while it is the active tab. */
  #duplicateSince: number | null = null;
  /** Whether the call this tab deferred to was established in this bridge run. */
  #duplicateEstablished = false;
  /** The bridge run the last state came from; null before the first state. */
  #run: string | null = null;
  /** Revisions only order snapshots within one bridge run. */
  #rev = -1;
  /** A delayed snapshot from a run already left cannot terminate a newer explicit attempt. */
  readonly #retiredRuns = new Set<string>();
  /** A failed microphone attempt must never silently retry the same direct Call action. */
  #startedPlacement: string | null = null;
  #ownedLocalCall: OwnedLocalCall | null = null;
  /** Retained after local media idle so current bridge state can settle a media-only loss. */
  #provisionalLocalLoss: OwnedLocalCall | null = null;
  #localCall: LocalCallPhase = "idle";
  /** The bridge accepted this media attempt, so a bridge ending applies to it. */
  #callAcknowledged = false;
  /** Whether the last bridge state carried a drop, including before this page held any call. */
  #bridgeDropped = false;
  /** A phone media observation that must not outrank a final authenticated bridge ending. */
  #pendingMediaDrop: CallDropReason | null = null;
  #awaitingLocalEnding = false;

  constructor(opts: { now: () => number; handoverMs?: number }) {
    this.#now = opts.now;
    this.#handoverMs = opts.handoverMs ?? HANDOVER_MS;
  }

  /** Whether released laptop media still awaits the bridge's final disposition. */
  get awaitingLocalEnding(): boolean {
    return this.#awaitingLocalEnding;
  }

  /** Records `input` and returns what the page must do about it, in order. */
  handle(input: PageSessionInput): PageSessionEffect[] {
    switch (input.type) {
      case "loaded":
        return this.#loaded(input.remote, !input.linkSpent && input.startOnOpen === true);
      case "state":
        return this.#state(input.run, input.rev, input.state);
      case "no-state-yet":
        return this.#noStateYet();
      case "local-call":
        if (input.phase === "idle" && this.#ownedLocalCall !== null && this.#localCall === "live") {
          this.#awaitingLocalEnding = this.#provisionalLocalLoss === null;
          this.#provisionalLocalLoss = this.#ownedLocalCall;
        }
        this.#localCall = input.phase;
        if (input.phase === "connecting" || input.phase === "idle") this.#callAcknowledged = false;
        if (input.phase === "live") this.#callAcknowledged = true;
        if (input.phase === "connecting" || input.phase === "idle") this.#ownedLocalCall = null;
        if (input.phase === "connecting") {
          this.#pendingMediaDrop = null;
          this.#provisionalLocalLoss = null;
          this.#awaitingLocalEnding = false;
        }
        if (input.phase === "idle" && this.#pendingMediaDrop !== null) {
          const fallback = this.#pendingMediaDrop;
          this.#pendingMediaDrop = null;
          return [{ kind: "finish-call", fallback }];
        }
        return [];
      case "local-start-acknowledged":
        if (this.#localCall === "idle") return [];
        this.#callAcknowledged = true;
        return input.state === null ? [] : this.#ownCallEffects(input.state.call);
      case "media-dropped":
        if (this.#remote) this.#pendingMediaDrop = input.reason;
        else this.#provisionalLocalLoss = this.#ownedLocalCall;
        return [];
      case "call-ended":
        // This page's call: still up and acknowledged, or lost locally but not yet explained.
        return (this.#localCall !== "idle" && this.#callAcknowledged) || this.#provisionalLocalLoss !== null
          ? [{ kind: "call-ended", by: input.by }]
          : [];
      case "final-call-state": {
        const final = input.state;
        const terminal = final !== null && (final.call.phase === "idle" || final.call.phase === "ending");
        const dropped = terminal ? final.call.dropped ?? null : input.fallback;
        return dropped === null
          ? [{ kind: "clear-call-drop" }, { kind: "close-tab", message: "You can close this tab." }]
          : [{ kind: "release-call", dropped }];
      }
      case "confirmed-ending":
        this.#awaitingLocalEnding = false;
        this.#ownedLocalCall = null;
        this.#provisionalLocalLoss = null;
        return [];
      case "pagehide":
        return !this.#remote && this.#localCall !== "idle" ? [{ kind: "send-hang-up" }] : [];
    }
  }

  #loaded(remote: boolean, startOnOpen: boolean): PageSessionEffect[] {
    this.#remote = remote;
    if (!remote) return [];
    this.#decided = true;
    return startOnOpen ? [{ kind: "start-phone-call" }] : [];
  }

  /** Whether a snapshot can still speak for the current bridge; callers check before rendering it. */
  acceptsState(run: string, rev: number): boolean {
    return !this.#retiredRuns.has(run) && (this.#run !== run || rev > this.#rev);
  }

  #state(run: string, rev: number, state: BridgeState): PageSessionEffect[] {
    if (!this.acceptsState(run, rev)) return [];
    const restarted = this.#run !== null && run !== this.#run;
    if (restarted) {
      if (this.#run !== null) this.#retiredRuns.add(this.#run);
      this.#ownedLocalCall = null;
      this.#duplicateEstablished = false;
      this.#startedPlacement = null;
      // A different process cannot confirm how the previous process's call ended.
      this.#provisionalLocalLoss = null;
    }
    this.#run = run;
    this.#rev = rev;
    if (restarted && (this.#localCall !== "idle" || this.#awaitingLocalEnding)) return [{ kind: "end-local-call", why: "bridge-restarted" }];

    const clearDrop: PageSessionEffect[] = !restarted && this.#bridgeDropped && state.call.dropped === undefined
      ? [{ kind: "clear-call-drop" }] : [];
    this.#bridgeDropped = state.call.dropped !== undefined;
    if (this.#remote && this.#localCall !== "idle" && state.call.media === "phone" && (state.call.phase === "connecting" || state.call.phase === "live")) {
      this.#callAcknowledged = true;
    }
    const provisional = this.#provisionalLocalLoss;
    if (provisional !== null && provisional.run === run && rev > provisional.rev) {
      if (state.call.dropped !== undefined) {
        this.#provisionalLocalLoss = null;
        this.#awaitingLocalEnding = false;
        return [...clearDrop, { kind: "release-call", dropped: state.call.dropped }];
      }
      if (state.call.media === "phone" && state.call.phase === "live") {
        this.#provisionalLocalLoss = null;
        return [...clearDrop, { kind: "end-local-call", why: "moved-to-phone" }];
      }
      if (state.call.phase === "idle" && state.call.placement === null) {
        this.#provisionalLocalLoss = null;
        return [...clearDrop, { kind: "close-tab", message: "You can close this tab." }];
      }
    }
    const ownCallEffects = this.#ownCallEffects(state.call);
    if (ownCallEffects.length > 0) return [...clearDrop, ...ownCallEffects];
    return [...clearDrop, ...(this.#remote ? [] : this.#localState(state))];
  }

  /** Only an accepted laptop offer can turn shared call state into a local ending. */
  #ownCallEffects(call: BridgeState["call"]): PageSessionEffect[] {
    if (this.#localCall === "idle" || !this.#callAcknowledged) return [];
    if (!this.#remote && this.#run !== null && call.media === "laptop" && (call.phase === "connecting" || call.phase === "live")) {
      this.#ownedLocalCall = { run: this.#run, rev: this.#rev };
    }
    if (call.dropped !== undefined) {
      this.#ownedLocalCall = null;
      return [{ kind: "release-call", dropped: call.dropped }];
    }
    if (call.phase === "ending") {
      // A laptop call that was handed to the phone ends with the move, not as a hang-up.
      if (!this.#remote && this.#ownedLocalCall !== null) return [{ kind: "release-call", dropped: null }];
      return [{ kind: "end-call" }];
    }
    if (call.phase === "idle" && call.placement === null) {
      this.#ownedLocalCall = null;
      return [{ kind: "release-call", dropped: null }];
    }
    return [];
  }

  /** Starting and deferring are local-page decisions; a phone's link already chose its call. */
  #localState(state: BridgeState): PageSessionEffect[] {
    // A dropped phone owns no laptop tab or microphone. This page can end or replace it.
    const otherCallUp = state.call.phase !== "idle" && state.call.phase !== "awaiting-rejoin";
    const established = state.call.phase === "live" || state.call.phase === "ending";
    if (!this.#decided) {
      this.#decided = true;
      if (this.#localCall !== "idle") return [];
      if (otherCallUp) {
        this.#duplicateSince = this.#now();
        this.#duplicateEstablished = established;
        return [{ kind: "show-duplicate" }];
      }
      return this.#startPlacedCall(state.call.placement);
    }

    if (this.#duplicateSince !== null) {
      this.#duplicateEstablished ||= established;
      if (otherCallUp) return [];
      const handover = this.#now() - this.#duplicateSince < this.#handoverMs;
      this.#duplicateSince = null;
      if (state.call.placement?.status === "waiting") return [{ kind: "leave-duplicate" }, ...this.#startPlacedCall(state.call.placement)];
      if (handover || !this.#duplicateEstablished) return [{ kind: "leave-duplicate" }];
      return [{ kind: "leave-duplicate" }, { kind: "close-tab", message: CALL_ENDED_IN_OTHER_TAB }];
    }
    return otherCallUp ? [] : this.#startPlacedCall(state.call.placement);
  }

  /** Only a current placement from a direct Call action can start media on a snapshot. */
  #startPlacedCall(placement: BridgeState["call"]["placement"]): PageSessionEffect[] {
    if (this.#localCall !== "idle" || placement?.status !== "waiting" || placement.startOnArrival !== true ||
        placement.id === this.#startedPlacement || (placement.expiresAt !== undefined && this.#now() >= placement.expiresAt)) return [];
    this.#startedPlacement = placement.id;
    return [{ kind: "start-placed-call", id: placement.id }];
  }

  #noStateYet(): PageSessionEffect[] {
    if (this.#decided) return [];
    this.#decided = true;
    return [];
  }
}
