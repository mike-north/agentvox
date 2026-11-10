/**
 * Judgments the runner makes about every run, apart from what a scenario asserts: what may never
 * reach the voice model, what proves the microphone carried the request's words, which `say`
 * path answered a request, and whether a stalled run was waiting on a permission prompt. Each takes evidence the run already holds and decides nothing else.
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { GuardRecord } from "./port-guard.js";
import type { Check } from "./scenario.js";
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
 * How many voiced packets in a row (200 ms of 20 ms frames) count as the start of sound. Silence
 * still costs Opus 35 to 57 bytes a frame, the stream's opening frames the most, so a single
 * opening frame can cross the voiced threshold by a few bytes; the request's words, and Chrome's
 * fallback tone, are voiced for dozens of frames in a row.
 */
export const SUSTAINED_VOICED_PACKETS = 10;

/** Where packets in a row of voiced packets were noted, as the stand-in records them. */
export interface VoicedPacket {
  readonly index: number;
  readonly ms: number;
}

/** The first voiced packet that starts {@link SUSTAINED_VOICED_PACKETS} voiced packets in a row, if any. */
export function sustainedVoiceStart(voicedAt: readonly VoicedPacket[]): VoicedPacket | null {
  let start = 0;
  for (let i = 0; i < voicedAt.length; i++) {
    const here = voicedAt[i];
    const before = voicedAt[i - 1];
    if (here === undefined) break;
    if (before === undefined || here.index !== before.index + 1) start = i;
    if (i - start + 1 >= SUSTAINED_VOICED_PACKETS) return voicedAt[start] ?? null;
  }
  return null;
}

/**
 * Whether sound began after the file's leading silence. Chrome falls back to its own beeping fake
 * microphone when it cannot read the capture file, and that sounds at once; the request's words
 * start only after the pause. Sound means a sustained run of voiced packets, not one loud packet.
 * Allows a quarter of the pause for start-up jitter.
 */
export function speechFollowedSilence(audio: { readonly firstPacketMs: number | null; readonly voicedAt: readonly VoicedPacket[] }): boolean {
  const start = sustainedVoiceStart(audio.voicedAt);
  if (audio.firstPacketMs === null || start === null) return false;
  return start.ms - audio.firstPacketMs >= LEADING_SILENCE_MS * 0.75;
}

/**
 * The check every scenario that speaks makes once its request's speech has arrived: that the sound
 * is the request's file, not Chrome's own fake tone (see {@link speechFollowedSilence}).
 */
export function requestAudioCheck(audio: { readonly firstPacketMs: number | null; readonly firstVoicedMs: number | null; readonly voicedAt: readonly VoicedPacket[] }): Check {
  return {
    name: "the voiced audio is the request's file, not Chrome's own fake tone",
    ok: speechFollowedSilence(audio),
    evidence: `first packet at ${String(audio.firstPacketMs)} ms, sound (${String(SUSTAINED_VOICED_PACKETS)} voiced packets in a row) from ${String(sustainedVoiceStart(audio.voicedAt)?.ms ?? "never")} ms, first single voiced packet at ${String(audio.firstVoicedMs)} ms (the file's words start ${String(LEADING_SILENCE_MS / 1000)} s in)`,
  };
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

/** A tool call the session was left asking permission for. */
export interface PermissionStall {
  readonly tool: string;
  readonly input: string | null;
}

/**
 * The tool call a session was stopped at, waiting on a permission prompt nobody in the loop
 * answers, or null if it asked for none. Claude Code runs the PreToolUse hooks (the port guard)
 * before it asks, so the call being asked about is the last one the guard let through before the
 * session's permission-request hook reached the bridge.
 */
export function permissionStall(events: readonly LoggedEvent[], guardLog: readonly GuardRecord[]): PermissionStall | null {
  const asked = events.some((e) => e.kind === "hooks.received" && (e.data as { hook?: unknown } | undefined)?.hook === "permission-request");
  if (!asked) return null;
  const allowed = guardLog.filter((r): r is Extract<GuardRecord, { event: "PreToolUse" }> => r.event === "PreToolUse" && r.allow);
  const last = allowed.at(-1);
  return last === undefined ? { tool: "an unknown tool", input: null } : { tool: last.tool, input: last.input };
}
