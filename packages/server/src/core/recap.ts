/**
 * Briefing for a voice session that is resuming an earlier conversation.
 *
 * Every GPT-Live session starts knowing only its fixed instructions, while the bridge retains
 * the recent transcript, the whiteboard, and the delegation in flight. This module turns that
 * retained state into one instructions append so the new session can carry on instead of
 * greeting the user as a stranger. It is pure: the router decides when to send it.
 *
 * Budget: the Live API caps an append at 500 tokens, so the recap is held under
 * {@link RECAP_MAX_CHARS} (about 350 tokens of prose) by trimming oldest speech first.
 */
import type { Whiteboard } from "./contracts.js";
import type { UserTurn } from "./turns.js";

/** Upper bound on the recap text, chosen to stay well inside the 500-token append limit. */
export const RECAP_MAX_CHARS = 1400;

/** Most recent user turns included, newest kept when the budget is tight. */
const MAX_TURNS = 6;
/** Characters of the assistant's last words included. */
const ASSISTANT_TAIL_CHARS = 300;

/** What the bridge still knows when a new voice session starts. */
export interface RecapSource {
  /** Retained user turns, oldest first. */
  readonly turns: readonly UserTurn[];
  /** Tail of what the voice said before the previous session ended. */
  readonly assistantTail: string;
  readonly whiteboard: Whiteboard | null;
  /** Delegation still being worked on in the terminal, if any. */
  readonly activeDelegationId: string | null;
}

function clip(text: string, max: number): string {
  const tidy = text.replace(/\s+/g, " ").trim();
  return tidy.length <= max ? tidy : `${tidy.slice(0, max - 1).trimEnd()}…`;
}

/**
 * The instructions append for a resumed session, or null when there is nothing to resume (a
 * first session, or one after "End conversation").
 */
export function buildRecap(source: RecapSource): string | null {
  const turns = source.turns.filter((t) => t.text !== "").slice(-MAX_TURNS);
  const tail = clip(source.assistantTail, ASSISTANT_TAIL_CHARS);
  if (turns.length === 0 && tail === "" && source.whiteboard === null && source.activeDelegationId === null) {
    return null;
  }

  const head =
    "Background only: you are resuming a conversation that was interrupted (the call dropped or was hung up). " +
    "Do not announce or summarize any of this. Open with a brief casual greeting, then wait; " +
    "use this context only once the user starts talking, as if you simply remember it.";
  const parts: string[] = [];
  if (source.whiteboard !== null) {
    parts.push(`On the whiteboard: "${clip(source.whiteboard.title, 80)}" — ${clip(source.whiteboard.summary, 240)}`);
  }
  if (source.activeDelegationId !== null) {
    parts.push("Work from the last request is still in progress in the terminal; its result will arrive as commentary.");
  }
  if (tail !== "") parts.push(`The last thing you said: "${tail}"`);

  const fixed = [head, ...parts].join("\n");
  let budget = RECAP_MAX_CHARS - fixed.length - "\nThe user said recently:\n".length;
  const lines: string[] = [];
  // Newest turns matter most, so fill the budget from the end and keep whatever fits.
  for (const turn of [...turns].reverse()) {
    const line = `- "${clip(turn.text, 280)}"`;
    if (line.length + 1 > budget) break;
    lines.unshift(line);
    budget -= line.length + 1;
  }
  const speech = lines.length > 0 ? `\nThe user said recently:\n${lines.join("\n")}` : "";
  return `${fixed}${speech}`;
}
