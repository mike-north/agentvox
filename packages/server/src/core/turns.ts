/**
 * Reassembly of Live transcript deltas into user turns and a recent-assistant tail.
 *
 * GPT-Live streams `session.input_transcript.delta` / `session.output_transcript.delta`
 * fragments stamped with `start_ms`/`end_ms` on the session timeline. There is no turn-complete
 * event, and `session.delegation.created` carries only an `offset_ms`, never the request text. So
 * the delegation router rebuilds "what the user asked" from the user fragments spoken since the
 * previous delegation. This module owns that reconstruction.
 *
 * Invariants: fragments are ordered by `start_ms` (not arrival order, because transcription can
 * land late); memory is bounded by discarding fragments older than the retention window.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 */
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

/** A contiguous stretch of user speech. */
export interface UserTurn {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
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
 * "what did the user just ask?" and "what has the assistant been saying?".
 */
export class TranscriptAssembler {
  readonly #turnGapMs: number;
  readonly #retentionMs: number;
  readonly #input: Fragment[] = [];
  readonly #output: Fragment[] = [];
  #newestMs = 0;
  #lastDelegationOffsetMs: number | null = null;

  constructor(options: TranscriptAssemblerOptions = {}) {
    this.#turnGapMs = options.turnGapMs ?? DEFAULT_TURN_GAP_MS;
    this.#retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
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
   * Remembers the session-timeline position of the newest delegation so the next request is
   * taken from the speech after it. Callers pass `session.delegation.created`'s `offset_ms`.
   */
  markDelegation(offsetMs: number): void {
    this.#lastDelegationOffsetMs = offsetMs;
  }

  /** Timeline position of the most recent delegation, or null before the first one. */
  get lastDelegationOffsetMs(): number | null {
    return this.#lastDelegationOffsetMs;
  }

  /**
   * Forgets every fragment and the delegation marker. Must be called whenever a voice session
   * ends: each GPT-Live session has its own timeline starting at 0 ms, so fragments from a
   * previous session would otherwise be merge-sorted into the next one's turns word by word.
   */
  reset(): void {
    this.#input.length = 0;
    this.#output.length = 0;
    this.#newestMs = 0;
    this.#lastDelegationOffsetMs = null;
  }

  /** User turns currently retained, oldest first. */
  turns(): UserTurn[] {
    return this.#group(this.#input);
  }

  /**
   * The user's spoken request: all user speech fragments starting at or after `sinceOffsetMs`
   * (null means from the beginning) and, when given, before `untilOffsetMs`. Fragments are
   * filtered individually, so a turn straddling a boundary contributes only its in-range part.
   * Turns are joined with a space. When the range holds no speech (the model re-delegated
   * without new words) the most recent turn is returned instead; empty string only if the user
   * has said nothing at all.
   */
  requestTextSince(sinceOffsetMs: number | null, untilOffsetMs?: number): string {
    const inRange = this.#input.filter(
      (f) =>
        (sinceOffsetMs === null || f.startMs >= sinceOffsetMs) &&
        (untilOffsetMs === undefined || f.startMs < untilOffsetMs),
    );
    const grouped = this.#group(inRange);
    const chosen = grouped.length > 0 ? grouped : this.turns().slice(-1);
    return chosen.map((t) => t.text).join(" ");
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
    insertOrdered(list, { startMs: delta.start_ms, endMs: delta.end_ms, text: delta.delta });
    this.#newestMs = Math.max(this.#newestMs, delta.end_ms);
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
