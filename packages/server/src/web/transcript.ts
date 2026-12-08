/**
 * Transcript log for the companion page: the conversation as a readable sequence of turns, so
 * the user can look back at what was just said (for instance a question the voice asked while
 * they were distracted).
 *
 * GPT-Live is full duplex, so the two speakers' fragments interleave and arrive without turn
 * boundaries. A fragment extends the speaker's current turn unless a gap on the session timeline
 * larger than {@link TURN_GAP_MS} separates it from that turn's last fragment, in which case a
 * new turn starts. Turns are ordered by their first fragment's start time. Memory is bounded by
 * {@link MAX_TURNS}; the oldest turns are dropped.
 *
 * Fragments without timeline position (server `caption` events, used when this page is only
 * watching a conversation held elsewhere) extend the speaker's turn only while that speaker
 * also made the most recent turn overall.
 *
 * Forgetting the conversation clears all retained turns and discards both kinds of fragment
 * until the current session ends, so trailing speech cannot repopulate the transcript.
 *
 * This module is DOM-free so the grouping rules can be unit tested.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations#transcript-deltas
 */

/** Who is speaking. */
export type TranscriptRole = "user" | "assistant";

/** Silence on the session timeline that starts a new turn for a speaker. */
export const TURN_GAP_MS = 1500;

/** Most turns retained; older ones are dropped from the front. */
export const MAX_TURNS = 200;

/** One contiguous stretch of speech by one speaker. */
export interface TranscriptTurn {
  readonly id: number;
  readonly role: TranscriptRole;
  readonly text: string;
  /** Session-timeline start of the first fragment; null for turns built from untimed text. */
  readonly startMs: number | null;
}

interface MutableTurn {
  readonly id: number;
  readonly role: TranscriptRole;
  text: string;
  startMs: number | null;
  endMs: number | null;
}

/** Result of applying a fragment: which turn changed, and whether it is new. */
export interface TranscriptChange {
  readonly turn: TranscriptTurn;
  readonly created: boolean;
}

export class TranscriptLog {
  readonly #turns: MutableTurn[] = [];
  #nextId = 1;
  /** The forgotten session may still deliver fragments while it closes. */
  #forgotten = false;

  /** All retained turns, oldest first. */
  turns(): readonly TranscriptTurn[] {
    return this.#turns.map(freeze);
  }

  /** Applies a timed transcript fragment with its own spacing, or returns null if forgotten. */
  addDelta(role: TranscriptRole, delta: string, startMs: number, endMs: number): TranscriptChange | null {
    if (this.#forgotten) return null;
    const current = this.#latest(role);
    const continues = current?.endMs != null && startMs - current.endMs <= TURN_GAP_MS;
    if (continues) {
      current.text += delta;
      current.endMs = Math.max(current.endMs ?? endMs, endMs);
      return { turn: freeze(current), created: false };
    }
    return this.#start(role, delta, startMs, endMs);
  }

  /** Applies untimed text from a server caption event, or returns null if forgotten. */
  addText(role: TranscriptRole, text: string): TranscriptChange | null {
    if (this.#forgotten) return null;
    const last = this.#turns.at(-1);
    if (last?.role === role) {
      last.text += text;
      return { turn: freeze(last), created: false };
    }
    return this.#start(role, text, null, null);
  }

  /** Erases the conversation and ignores its remaining fragments until {@link endSession}. */
  forgetCurrentSession(): void {
    this.#turns.length = 0;
    this.#forgotten = true;
  }

  /**
   * Marks the end of the current session's timeline: the next session's fragments restart at
   * 0 ms and can be recorded again without extending any retained timed turn from this one.
   */
  endSession(): void {
    this.#forgotten = false;
    for (const turn of this.#turns) turn.endMs = null;
  }

  #latest(role: TranscriptRole): MutableTurn | undefined {
    for (let i = this.#turns.length - 1; i >= 0; i--) {
      const turn = this.#turns[i];
      if (turn?.role === role) return turn;
    }
    return undefined;
  }

  #start(role: TranscriptRole, text: string, startMs: number | null, endMs: number | null): TranscriptChange {
    const turn: MutableTurn = { id: this.#nextId++, role, text: text.trimStart(), startMs, endMs };
    this.#turns.push(turn);
    if (this.#turns.length > MAX_TURNS) this.#turns.shift();
    return { turn: freeze(turn), created: true };
  }
}

function freeze(turn: MutableTurn): TranscriptTurn {
  return { id: turn.id, role: turn.role, text: turn.text, startMs: turn.startMs };
}
