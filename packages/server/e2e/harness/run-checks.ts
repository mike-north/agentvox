/**
 * Judgments the runner makes about every run, apart from what a scenario asserts: what may never
 * reach the voice model, what proves the microphone carried the request's words, and which `say`
 * path answered a request. Each takes evidence the run already holds and decides nothing else.
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { SayPath } from "./scratch-session.js";

/**
 * A reply token as the bridge mints them: `vrt_` and token characters. The token lets `say`
 * answer one request; the voice model must never see it, since it could then speak for Claude.
 */
const REPLY_TOKEN = /vrt_[A-Za-z0-9_-]+/g;

/**
 * Where a reply token appears in `received` (everything the voice model got), by index and length
 * only: the token itself is never repeated into a report.
 */
export function replyTokensIn(received: readonly string[]): string[] {
  return received.flatMap((text, index) => [...text.matchAll(REPLY_TOKEN)].map((m) => `message ${String(index)}: vrt_… (${String(m[0].length)} chars)`));
}

/** The pause before the request's words in the fake microphone file; see `synthesizeSpeech`. */
export const LEADING_SILENCE_MS = 12_000;

/**
 * Whether the voiced audio began after the file's leading silence. Chrome falls back to its own
 * beeping fake microphone when it cannot read the capture file, and that sounds at once; the
 * request's words start only after the pause. Allows a quarter of the pause for start-up jitter.
 */
export function speechFollowedSilence(audio: { readonly firstPacketMs: number | null; readonly firstVoicedMs: number | null }): boolean {
  if (audio.firstPacketMs === null || audio.firstVoicedMs === null) return false;
  return audio.firstVoicedMs - audio.firstPacketMs >= LEADING_SILENCE_MS * 0.75;
}

/**
 * The `say` paths that answered `request`, from the bridge's `request.tool-used` summaries: the
 * MCP tool reads "used vox say", a Bash call reads "ran `… vox say …`".
 */
export function sayPathsUsed(events: readonly LoggedEvent[], request: string): SayPath[] {
  const paths = new Set<SayPath>();
  for (const e of events) {
    if (e.kind !== "request.tool-used" || e.request !== request) continue;
    const summary = (e.data as { summary?: unknown }).summary;
    if (typeof summary !== "string") continue;
    if (summary === "used vox say") paths.add("mcp");
    else if (summary.startsWith("ran `") && /(?:^|[\s/;&|(])vox say\b/.test(summary.slice(5))) paths.add("cli");
  }
  return [...paths].sort();
}
