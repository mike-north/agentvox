/**
 * Reassembly of Live transcript deltas into turns: the conversation since a delegation, and a
 * recent-assistant tail.
 *
 * GPT-Live streams `session.input_transcript.delta` / `session.output_transcript.delta`
 * fragments stamped with `start_ms`/`end_ms` on the session timeline. There is no turn-complete
 * event, and `session.delegation.created` carries only an `offset_ms`, never the request text. So
 * the delegation router rebuilds "what the user asked", and what the voice model said in between,
 * from the fragments each delegation claims. This module owns that reconstruction;
 * choosing which of the voice model's words a request carries is `core/exchange.ts`'s.
 *
 * Every Live session numbers its timeline from 0 ms, while the bridge outlives sessions. So each
 * session is anchored to a wall-clock epoch ({@link TranscriptAssembler.beginSession}) and every
 * fragment and delegation marker is stored at `epoch + offset`. Two sessions therefore never
 * share a timeline, and speech after the last delegation of a dropped call survives a reconnect.
 *
 * A delegation cuts the transcript inside the user's turn more often than not: GPT-Live places
 * `offset_ms` where it decided to hand the work over, which can fall inside the user's last word,
 * and that word's fragment can only be transcribed, and so only arrive, after the delegation
 * event. So a request is not a time window. Each user fragment is claimed by exactly one request:
 * a request takes every unclaimed fragment that starts before its cut, and the rest of the user
 * turn the cut falls inside. A fragment that arrives after its request was cut stays unclaimed,
 * so the next request takes it; one that starts inside what that request was cut from is
 * reported as late ({@link FragmentArrival}). A delegation that claims nothing before its cut,
 * and falls inside or within the turn gap of the most recent user turn, was delegated for that
 * turn: it claims the turn's words no request has claimed (they began at or after its offset),
 * and when every word was already claimed it repeats the turn, naming the requests that claimed
 * it, so a second delegation of words already handed over can be recognised as such. One that
 * falls further from the turn carries no words: a delegation far
 * from any speech cannot be told from one whose words are still being transcribed.
 *
 * A re-bind is a boundary too: what was said while the bridge served one session is never carried
 * into a request, or a recap, for the session bound after it.
 *
 * Invariants: fragments are ordered by absolute start time (not arrival order, because
 * transcription can land late); no user fragment is ever claimed twice or skipped by the requests
 * that follow it; memory is bounded by discarding fragments older than the retention window,
 * measured back from the newest fragment.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 */
import type { ExchangeSpeaker } from "@agtvox/contracts";
import type {
  InputTranscriptDeltaEvent,
  OutputTranscriptDeltaEvent,
} from "openai/resources/live/live";

/** Silence between two user fragments, in ms, above which they belong to different turns. */
export const DEFAULT_TURN_GAP_MS = 900;

/** How much session time (ms) of transcript to keep; older fragments are dropped. */
export const DEFAULT_RETENTION_MS = 10 * 60 * 1000;

/** Tunables for {@link TranscriptAssembler}. */
export interface TranscriptAssemblerOptions {
  /** Gap between fragments (previous `end_ms` to next `start_ms`) that starts a new turn. */
  readonly turnGapMs?: number;
  /** Session-time window of transcript retained, measured back from the newest fragment. */
  readonly retentionMs?: number;
}

/** One transcript fragment positioned on the session timeline. */
interface Fragment {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  /** Identity within this assembler, independent of the request that later claims it. */
  readonly deliveryId: number;
  /** Whether a context batch has taken responsibility for this fragment. */
  batched: boolean;
}

/** A user fragment, and the request that took it (null while none has). */
interface UserFragment extends Fragment {
  claimedBy: string | null;
}

/**
 * How a user fragment arrived relative to the requests already cut: `current` when no request
 * was cut over its stretch of speech (the user talking on after a cut is current), `late` when it
 * starts before the end of what the latest request was cut from. A late fragment belonged with
 * that request, which was handed over without it; it is kept, unclaimed, for the next request.
 * `before-binding` when it starts before the bridge was bound to the session now served ({@link
 * TranscriptAssembler.beginBinding}): it was said to another binding, and is not kept.
 */
export type FragmentArrival = "current" | "late" | "before-binding";

/** What one delegation takes from the transcript. */
export interface RequestCut {
  /** Identities of the fragments needed to reconstruct this request. */
  readonly fragmentIds: readonly number[];
  /** Identities in the latest user turn that the delegation can ask the session to act on. */
  readonly intendedFragmentIds: readonly number[];
  /**
   * The request's raw conversation, oldest first by absolute start time: the user turns made of
   * the fragments this request claimed, and the voice model's turns since the previous cut. When
   * the request claimed no user speech and the cut falls inside or within the turn gap of the most
   * recent user turn (the model re-delegated without new words), it is that turn alone, as the
   * request it repeats; otherwise it is empty.
   */
  readonly turns: ExchangeTurn[];
  /**
   * The requests that claimed the user turn this request repeats, oldest first, when it claimed
   * nothing of its own and every fragment of that turn was already claimed; otherwise empty.
   */
  readonly repeats: readonly string[];
  /**
   * Whether the user's latest claimed fragment ends within the turn gap of the cut, or after it:
   * the user may still have been speaking, so a final fragment of that turn may yet arrive.
   */
  readonly userTurnOpen: boolean;
}

/** A contiguous stretch of one speaker's speech (the user's, unless said otherwise). */
export interface UserTurn {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

/** A turn of either speaker, as {@link TranscriptAssembler.takeRequest} returns it. */
export interface ExchangeTurn extends UserTurn {
  readonly speaker: ExchangeSpeaker;
}

/** New conversation fragments and their identities, in chronological order. */
export interface SettledBatch {
  readonly turns: ExchangeTurn[];
  /** Fragment identities for each corresponding non-empty turn. */
  readonly turnFragments: readonly (readonly number[])[];
  readonly fragmentIds: readonly number[];
}

/** Collapses runs of whitespace; fragments carry their own spacing so joining is plain concatenation. */
function tidy(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Inserts keeping start_ms order; equal start times keep arrival order. */
function insertOrdered<F extends Fragment>(list: F[], fragment: F): void {
  const lastNotAfter = list.findLastIndex((f) => f.startMs <= fragment.startMs);
  list.splice(lastNotAfter + 1, 0, fragment);
}

/**
 * Collects transcript deltas for both speakers and answers the questions the router asks:
 * "what did the user just ask?" and "what has the assistant been saying?". All positions it
 * stores or returns are absolute (wall-clock) milliseconds; session offsets are converted on
 * the way in using the epoch of the current session.
 */
export class TranscriptAssembler {
  readonly #turnGapMs: number;
  readonly #retentionMs: number;
  readonly #input: UserFragment[] = [];
  readonly #output: Fragment[] = [];
  #newestMs = 0;
  /** Absolute position of the latest cut, where the next request's voice lines begin; null before the first. */
  #lastCutMs: number | null = null;
  /** Wall-clock time of the current session's 0 ms. Zero until the first session begins. */
  #epochMs = 0;
  /** Absolute time the bridge was last bound to a session; speech that starts earlier is not kept. */
  #bindingMs = Number.NEGATIVE_INFINITY;
  /** Identities do not repeat when the binding changes. */
  #nextDeliveryId = 1;

  constructor(options: TranscriptAssemblerOptions = {}) {
    this.#turnGapMs = options.turnGapMs ?? DEFAULT_TURN_GAP_MS;
    this.#retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
  }

  /**
   * Anchors the session that is starting now: subsequent offsets are measured from `epochMs`
   * (wall-clock ms at the session's 0 ms). Earlier fragments are kept on the absolute timeline.
   */
  beginSession(epochMs: number): void {
    this.#epochMs = epochMs;
  }

  /**
   * The bridge was bound to a session at `atMs` (absolute): forgets every fragment and cut, and
   * from now on drops any fragment that starts before `atMs`, however late it arrives. Unlike
   * {@link clear}, the boundary outlasts the call.
   */
  beginBinding(atMs: number): void {
    this.clear();
    this.#bindingMs = atMs;
  }

  /** Converts a session offset of the current session to absolute milliseconds. */
  absoluteMs(offsetMs: number): number {
    return this.#epochMs + offsetMs;
  }

  /**
   * Records a user speech fragment and says whether it arrived after the request it belongs with
   * was cut ({@link FragmentArrival}).
   */
  feedInput(delta: InputTranscriptDeltaEvent): FragmentArrival {
    const startMs = this.absoluteMs(delta.start_ms);
    const endMs = this.absoluteMs(delta.end_ms);
    if (startMs < this.#bindingMs) return "before-binding";
    insertOrdered(this.#input, { startMs, endMs, text: delta.delta, claimedBy: null, deliveryId: this.#nextDeliveryId++, batched: false });
    this.#noteNewest(endMs);
    return this.#lastCutMs !== null && startMs < this.#lastCutMs ? "late" : "current";
  }

  /**
   * Whether a delegation at `offsetMs` (a session offset) would fall inside an open user turn:
   * the user's latest fragment ends within the turn gap of it, or after it. Then the turn's final
   * fragment may not have arrived yet.
   */
  userTurnOpenAt(offsetMs: number): boolean {
    const cutMs = this.absoluteMs(offsetMs);
    const latest = this.latestInputEndMs();
    return latest !== null && latest + this.#turnGapMs >= cutMs;
  }

  /**
   * Whether a cut at `offsetMs` (a session offset) would claim any of the user's words: some
   * unclaimed fragment holding text starts before it.
   */
  claimsAt(offsetMs: number): boolean {
    const cutMs = this.absoluteMs(offsetMs);
    return this.#input.some((f) => f.claimedBy === null && f.startMs < cutMs && f.text.trim() !== "");
  }

  /** Absolute end of the latest-ending user fragment received, or null when none is kept. */
  latestInputEndMs(): number | null {
    return this.#input.reduce<number | null>((end, f) => (end === null ? f.endMs : Math.max(end, f.endMs)), null);
  }

  /** Records a voice fragment; false means it predates the current binding. */
  feedOutput(delta: OutputTranscriptDeltaEvent): boolean {
    return this.#add(this.#output, delta);
  }

  /** Takes the fragments not yet offered as context, without claiming them for a request. */
  takeSettled(): SettledBatch {
    const pending = [
      ...this.#input.filter((f) => !f.batched).map((fragment) => ({ fragment, speaker: "user" as const })),
      ...this.#output.filter((f) => !f.batched).map((fragment) => ({ fragment, speaker: "voice" as const })),
    ].sort((a, b) => a.fragment.startMs - b.fragment.startMs || a.fragment.deliveryId - b.fragment.deliveryId);
    const groups: { speaker: ExchangeSpeaker; fragments: Fragment[]; endMs: number }[] = [];
    for (const { fragment, speaker } of pending) {
      fragment.batched = true;
      const previous = groups.at(-1);
      if (previous?.speaker === speaker && fragment.startMs - previous.endMs <= this.#turnGapMs) {
        previous.fragments.push(fragment);
        previous.endMs = Math.max(previous.endMs, fragment.endMs);
      } else {
        groups.push({ speaker, fragments: [fragment], endMs: fragment.endMs });
      }
    }
    const nonempty = groups.map(({ speaker, fragments }) => ({ turn: { ...this.#turnOf(fragments), speaker }, fragments })).filter(({ turn }) => turn.text !== "");
    return {
      turns: nonempty.map(({ turn }) => turn),
      turnFragments: nonempty.map(({ fragments }) => fragments.map((fragment) => fragment.deliveryId)),
      fragmentIds: pending.map(({ fragment }) => fragment.deliveryId),
    };
  }

  /**
   * Cuts request `requestId` for a delegation at `offsetMs` (`session.delegation.created`'s
   * `offset_ms`): claims every unclaimed user fragment that starts before the cut, and every later unclaimed
   * one that continues the user turn the cut falls inside (no gap wider than the turn gap). The
   * voice model's turns from the previous cut up to this request's end come with it, as context.
   * Nothing is filtered or shortened here: deciding which voice lines a request carries is
   * `core/exchange.ts`'s job.
   */
  takeRequest(offsetMs: number, requestId: string): RequestCut {
    const cutMs = this.absoluteMs(offsetMs);
    const taken: UserFragment[] = [];
    let turnEndMs: number | null = null;
    for (const fragment of this.#input) {
      if (fragment.claimedBy !== null) continue;
      const continues = turnEndMs !== null && fragment.startMs - turnEndMs <= this.#turnGapMs;
      if (fragment.startMs >= cutMs && !continues) break;
      taken.push(fragment);
      turnEndMs = turnEndMs === null ? fragment.endMs : Math.max(turnEndMs, fragment.endMs);
    }
    for (const fragment of taken) fragment.claimedBy = requestId;
    const sinceMs = this.#lastCutMs;
    const untilMs = turnEndMs === null ? cutMs : Math.max(cutMs, turnEndMs);
    this.#lastCutMs = untilMs;
    const userTurnOpen = turnEndMs !== null && turnEndMs + this.#turnGapMs >= cutMs;

    const user = this.#group(taken);
    if (user.length === 0) return this.#repeatLatestTurn(cutMs, requestId);
    const voiceFragments = this.#output.filter((f) => (sinceMs === null || f.startMs >= sinceMs) && f.startMs < untilMs);
    const voice = this.#group(voiceFragments);
    const tagged: ExchangeTurn[] = [
      ...user.map((t) => ({ ...t, speaker: "user" as const })),
      ...voice.map((t) => ({ ...t, speaker: "voice" as const })),
    ];
    // Stable sort: at equal start times the user's turn comes first, as it was listed first.
    const fragments = [...taken, ...voiceFragments].sort((a, b) => a.startMs - b.startMs || a.deliveryId - b.deliveryId);
    const latestUser = this.#fragmentGroups(taken).filter((group) => this.#turnOf(group).text !== "").at(-1) ?? [];
    return { turns: tagged.sort((a, b) => a.startMs - b.startMs), fragmentIds: fragments.map((f) => f.deliveryId), intendedFragmentIds: latestUser.map((f) => f.deliveryId), userTurnOpen, repeats: [] };
  }

  /**
   * The cut at `cutMs` for request `requestId`, which claimed no user speech before its offset:
   * nothing when the cut is further than the turn gap from the most recent user turn. Otherwise
   * that turn is what the request was delegated for. Its words no request has claimed (they began
   * at or after the offset) are this request's, and it claims them, so no later request is handed
   * them again; when every word of it was already claimed, the request repeats the requests that
   * claimed them.
   */
  #repeatLatestTurn(cutMs: number, requestId: string): RequestCut {
    const latest = this.#fragmentGroups(this.#input)
      .map((group) => ({ group, turn: this.#turnOf(group) }))
      .filter(({ turn }) => turn.text !== "")
      .at(-1);
    if (
      latest === undefined ||
      latest.turn.startMs - cutMs > this.#turnGapMs ||
      cutMs - latest.turn.endMs > this.#turnGapMs
    ) {
      return { turns: [], fragmentIds: [], intendedFragmentIds: [], userTurnOpen: false, repeats: [] };
    }
    const words = latest.group.filter((f) => f.text.trim() !== "");
    const unclaimed = words.filter((f) => f.claimedBy === null);
    if (unclaimed.length === 0) {
      const repeats = [...new Set(words.flatMap((f) => (f.claimedBy === null ? [] : [f.claimedBy])))];
      return { turns: [{ ...latest.turn, speaker: "user" }], fragmentIds: words.map((f) => f.deliveryId), intendedFragmentIds: words.map((f) => f.deliveryId), userTurnOpen: false, repeats };
    }
    for (const fragment of unclaimed) fragment.claimedBy = requestId;
    const own = this.#turnOf(unclaimed);
    this.#lastCutMs = Math.max(this.#lastCutMs ?? cutMs, own.endMs);
    return { turns: [{ ...own, speaker: "user" }], fragmentIds: unclaimed.map((f) => f.deliveryId), intendedFragmentIds: unclaimed.map((f) => f.deliveryId), userTurnOpen: false, repeats: [] };
  }

  /**
   * Forgets every fragment and every cut: the user ended the conversation, so nothing said so
   * far should be carried into the next one.
   */
  clear(): void {
    this.#input.length = 0;
    this.#output.length = 0;
    this.#newestMs = 0;
    this.#lastCutMs = null;
  }

  /** User turns currently retained, oldest first. */
  turns(): UserTurn[] {
    return this.#group(this.#input);
  }

  /** Groups start-ordered fragments into turns separated by gaps wider than the turn gap. */
  #group(fragments: readonly Fragment[]): UserTurn[] {
    return this.#fragmentGroups(fragments)
      .map((group) => this.#turnOf(group))
      .filter((t) => t.text !== "");
  }

  /** Start-ordered fragments split where a gap wider than the turn gap separates them. */
  #fragmentGroups<F extends Fragment>(fragments: readonly F[]): F[][] {
    const groups: { endMs: number; members: F[] }[] = [];
    for (const fragment of fragments) {
      const current = groups.at(-1);
      if (current !== undefined && fragment.startMs - current.endMs <= this.#turnGapMs) {
        current.endMs = Math.max(current.endMs, fragment.endMs);
        current.members.push(fragment);
      } else {
        groups.push({ endMs: fragment.endMs, members: [fragment] });
      }
    }
    return groups.map((g) => g.members);
  }

  /** The turn a non-empty group of fragments makes. */
  #turnOf(group: readonly Fragment[]): UserTurn {
    const startMs = group[0]?.startMs ?? 0;
    const endMs = group.reduce((end, f) => Math.max(end, f.endMs), startMs);
    return { startMs, endMs, text: tidy(group.map((f) => f.text).join("")) };
  }

  /**
   * The tail of what the assistant said, at most `maxChars` characters, cut at a word boundary
   * so it never starts mid-word. Provides conversational context for a delegation.
   */
  recentAssistantText(maxChars: number): string {
    const full = tidy(this.#output.map((f) => f.text).join(""));
    if (full.length <= maxChars) return full;
    const tail = full.slice(full.length - maxChars);
    // Tail starts mid-word unless the preceding character was a space.
    const startsMidWord = full[full.length - maxChars - 1] !== " ";
    const space = tail.indexOf(" ");
    return startsMidWord && space >= 0 ? tail.slice(space + 1) : tail.trim();
  }

  #add(list: Fragment[], delta: { delta: string; start_ms: number; end_ms: number }): boolean {
    const startMs = this.absoluteMs(delta.start_ms);
    const endMs = this.absoluteMs(delta.end_ms);
    if (startMs < this.#bindingMs) return false;
    insertOrdered(list, { startMs, endMs, text: delta.delta, deliveryId: this.#nextDeliveryId++, batched: false });
    this.#noteNewest(endMs);
    return true;
  }

  #noteNewest(endMs: number): void {
    this.#newestMs = Math.max(this.#newestMs, endMs);
    this.#prune();
  }

  #prune(): void {
    const cutoff = this.#newestMs - this.#retentionMs;
    const keep = (list: Fragment[]): void => {
      const kept = list.filter((f) => f.endMs >= cutoff);
      if (kept.length !== list.length) list.splice(0, list.length, ...kept);
    };
    keep(this.#input);
    keep(this.#output);
  }
}
