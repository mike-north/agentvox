/**
 * Rolling caption state for the companion page: one live line per speaker.
 *
 * GPT-Live is full duplex, so user and assistant transcripts overlap and must grow
 * independently. Transcript deltas carry no turn boundary; a gap on the session timeline
 * between one fragment's `end_ms` and the next fragment's `start_ms` is what separates
 * utterances. When a gap is seen the speaker's line restarts with the new fragment.
 *
 * This module is DOM-free so the grouping rules can be unit tested.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations#transcript-deltas
 */

/** Who is speaking. */
export type CaptionRole = "user" | "assistant";

/** Silence on the session timeline that starts a new caption line. */
export const CAPTION_GAP_MS = 1500;

/** Longest caption kept; older text is dropped from the front so the line stays glanceable. */
export const CAPTION_MAX_CHARS = 280;

interface Line {
  text: string;
  /** `end_ms` of the latest fragment; null until the first fragment (or after a `caption` event). */
  endMs: number | null;
}

function clamp(text: string): string {
  if (text.length <= CAPTION_MAX_CHARS) return text;
  const tail = text.slice(text.length - CAPTION_MAX_CHARS);
  const firstSpace = tail.indexOf(" ");
  return "…" + (firstSpace === -1 ? tail : tail.slice(firstSpace + 1));
}

/** Tracks the current caption line of each speaker. */
export class CaptionTracker {
  readonly #lines: Record<CaptionRole, Line> = {
    user: { text: "", endMs: null },
    assistant: { text: "", endMs: null },
  };

  /**
   * Applies a transcript fragment and returns the speaker's updated line. Fragments are appended
   * verbatim (they carry their own spacing); a gap larger than {@link CAPTION_GAP_MS} since the
   * previous fragment starts a fresh line.
   */
  addDelta(role: CaptionRole, delta: string, startMs: number, endMs: number): string {
    const line = this.#lines[role];
    const startsNewUtterance = line.endMs === null || startMs - line.endMs > CAPTION_GAP_MS;
    line.text = clamp(startsNewUtterance ? delta.trimStart() : line.text + delta);
    line.endMs = endMs;
    return line.text;
  }

  /**
   * Replaces a speaker's line with server-provided caption text (a `caption` UiEvent). Server
   * captions have no session-timeline position, so the next transcript delta starts a new line.
   */
  setText(role: CaptionRole, text: string): string {
    const line = this.#lines[role];
    line.text = clamp(text);
    line.endMs = null;
    return line.text;
  }

  /** Current line for a speaker (empty string when silent). */
  text(role: CaptionRole): string {
    return this.#lines[role].text;
  }

  /** Clears both lines (a new voice session starts with a blank slate). */
  reset(): void {
    for (const role of ["user", "assistant"] as const) {
      this.#lines[role] = { text: "", endMs: null };
    }
  }
}
