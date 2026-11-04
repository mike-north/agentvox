/**
 * Reassembly of Live transcript deltas into turns: the conversation since a delegation, and a
 * recent-assistant tail.
 *
 * GPT-Live streams `session.input_transcript.delta` / `session.output_transcript.delta`
 * fragments stamped with `start_ms`/`end_ms` on the session timeline. There is no turn-complete
 * event, and `session.delegation.created` carries only an `offset_ms`, never the request text. So
 * the delegation router rebuilds "what the user asked", and what the voice model said in between,
 * from the fragments spoken since the previous delegation. This module owns that reconstruction;
 * choosing which of the voice model's words a request carries is `core/exchange.ts`'s.
 *
 * Every Live session numbers its timeline from 0 ms, while the bridge outlives sessions. So each
 * session is anchored to a wall-clock epoch ({@link TranscriptAssembler.beginSession}) and every
 * fragment and delegation marker is stored at `epoch + offset`. Two sessions therefore never
 * share a timeline, and speech after the last delegation of a dropped call survives a reconnect.
 *
 * Invariants: fragments are ordered by absolute start time (not arrival order, because
 * transcription can land late); memory is bounded by discarding fragments older than the
 * retention window, measured back from the newest fragment.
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
}

/** A contiguous stretch of one speaker's speech (the user's, unless said otherwise). */
export interface UserTurn {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

/** A turn of either speaker, as {@link TranscriptAssembler.exchangeSince} returns it. */
export interface ExchangeTurn extends UserTurn {
  readonly speaker: ExchangeSpeaker;
}

/** Collapses runs of whitespace; fragments carry their own spacing so joining is plain concatenation. */
function tidy(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Inserts keeping start_ms order; equal start times keep arrival order. */
function insertOrdered(list: Fragment[], fragment: Fragment): void {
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
  readonly #input: Fragment[] = [];
  readonly #output: Fragment[] = [];
  #newestMs = 0;
  #lastDelegationAtMs: number | null = null;
  /** Wall-clock time of the current session's 0 ms. Zero until the first session begins. */
  #epochMs = 0;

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

  /** Converts a session offset of the current session to absolute milliseconds. */
  absoluteMs(offsetMs: number): number {
    return this.#epochMs + offsetMs;
  }

  /** Records a user speech fragment. */
  feedInput(delta: InputTranscriptDeltaEvent): void {
    this.#add(this.#input, delta);
  }

  /** Records an assistant speech fragment. */
  feedOutput(delta: OutputTranscriptDeltaEvent): void {
    this.#add(this.#output, delta);
  }

  /**
   * Remembers the position of the newest delegation so the next request is taken from the
   * speech after it. Callers pass `session.delegation.created`'s `offset_ms`.
   */
  markDelegation(offsetMs: number): void {
    this.#lastDelegationAtMs = this.absoluteMs(offsetMs);
  }

  /** Absolute position of the most recent delegation, or null before the first one. */
  get lastDelegationAtMs(): number | null {
    return this.#lastDelegationAtMs;
  }

  /**
   * Forgets every fragment and the delegation marker: the user ended the conversation, so
   * nothing said so far should be carried into the next one.
   */
  clear(): void {
    this.#input.length = 0;
    this.#output.length = 0;
    this.#newestMs = 0;
    this.#lastDelegationAtMs = null;
  }

  /** User turns currently retained, oldest first. */
  turns(): UserTurn[] {
    return this.#group(this.#input);
  }

  /**
   * The conversation behind a spoken request: every turn of either speaker whose fragments start
   * at or after `sinceMs` (absolute; null means from the beginning) and, when given, before
   * `untilMs` (absolute), oldest first by absolute start time, so the order holds across a
   * resumed call. Fragments are filtered individually, so a turn straddling a boundary
   * contributes only its in-range part. When the range holds no user speech (the model
   * re-delegated without new words) the result is the most recent user turn alone, as the request
   * it repeats; empty only if the user has said nothing at all. Nothing is filtered or shortened
   * here: deciding which voice lines a request carries is `core/exchange.ts`'s job.
   */
  exchangeSince(sinceMs: number | null, untilMs?: number): ExchangeTurn[] {
    const inRange = (f: Fragment): boolean =>
      (sinceMs === null || f.startMs >= sinceMs) && (untilMs === undefined || f.startMs < untilMs);
    const user = this.#group(this.#input.filter(inRange));
    if (user.length === 0) return this.turns().slice(-1).map((t) => ({ ...t, speaker: "user" }));
    const voice = this.#group(this.#output.filter(inRange));
    const tagged: ExchangeTurn[] = [
      ...user.map((t) => ({ ...t, speaker: "user" as const })),
      ...voice.map((t) => ({ ...t, speaker: "voice" as const })),
    ];
    // Stable sort: at equal start times the user's turn comes first, as it was listed first.
    return tagged.sort((a, b) => a.startMs - b.startMs);
  }

  /** Groups start-ordered fragments into turns separated by gaps wider than the turn gap. */
  #group(fragments: readonly Fragment[]): UserTurn[] {
    const turns: { startMs: number; endMs: number; parts: string[] }[] = [];
    for (const fragment of fragments) {
      const current = turns.at(-1);
      if (current !== undefined && fragment.startMs - current.endMs <= this.#turnGapMs) {
        current.endMs = Math.max(current.endMs, fragment.endMs);
        current.parts.push(fragment.text);
      } else {
        turns.push({ startMs: fragment.startMs, endMs: fragment.endMs, parts: [fragment.text] });
      }
    }
    return turns
      .map((t) => ({ startMs: t.startMs, endMs: t.endMs, text: tidy(t.parts.join("")) }))
      .filter((t) => t.text !== "");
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

  #add(list: Fragment[], delta: { delta: string; start_ms: number; end_ms: number }): void {
    const startMs = this.absoluteMs(delta.start_ms);
    const endMs = this.absoluteMs(delta.end_ms);
    insertOrdered(list, { startMs, endMs, text: delta.delta });
    this.#newestMs = Math.max(this.#newestMs, endMs);
    this.#prune();
  }

  #prune(): void {
    const cutoff = this.#newestMs - this.#retentionMs;
    for (const list of [this.#input, this.#output]) {
      const kept = list.filter((f) => f.endMs >= cutoff);
      if (kept.length !== list.length) list.splice(0, list.length, ...kept);
    }
  }
}
