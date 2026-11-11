/**
 * Judgments the runner makes about every run, apart from what a scenario asserts: what may never
 * reach the voice model, what proves the microphone carried the request's words, which `say`
 * path answered a request, whether a stalled run was waiting on a permission prompt, and how
 * late the user's final words reached the bridge. Each takes evidence the run already holds and
 * decides nothing else.
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { GuardRecord } from "./port-guard.js";
import type { Caller, Check } from "./scenario.js";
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

/**
 * When the request's words play in the fake microphone file, and how much silence must come
 * before them in the packets the voice model receives.
 */
export interface RequestAudioTiming {
  /** The pause before the words, from when the page opens the microphone; see `synthesizeSpeech`. */
  readonly leadMs: number;
  /** The least run of silent packets before sound that tells the file from Chrome's fallback tone. */
  readonly minSilentMs: number;
}

/**
 * The request audio's timing for each caller. The companion page opens the microphone when Start
 * call is pressed, a moment before media flows, so nearly all of the pause reaches the model.
 * The phone page opens it as it loads, and media flows only once its offer has gone through the
 * mailbox and been answered, which took from one second to more than twelve under load. So the
 * phone's pause is longer, and less of it is required in the packets: Chrome's fallback tone is
 * voiced from the first packet, so two seconds of silence before sound still tell them apart.
 */
export const REQUEST_AUDIO: Readonly<Record<Caller, RequestAudioTiming>> = {
  "companion-page": { leadMs: 12_000, minSilentMs: 9_000 },
  "phone-link": { leadMs: 30_000, minSilentMs: 2_000 },
};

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
 * Whether sound began after at least `minSilentMs` of silent packets. Chrome falls back to its own
 * beeping fake microphone when it cannot read the capture file, and that sounds at once; the
 * request's words start only after the file's pause. Sound means a sustained run of voiced
 * packets, not one loud packet. The default is the companion page's ({@link REQUEST_AUDIO}).
 */
export function speechFollowedSilence(
  audio: { readonly firstPacketMs: number | null; readonly voicedAt: readonly VoicedPacket[] },
  minSilentMs = REQUEST_AUDIO["companion-page"].minSilentMs,
): boolean {
  const start = sustainedVoiceStart(audio.voicedAt);
  if (audio.firstPacketMs === null || start === null) return false;
  return start.ms - audio.firstPacketMs >= minSilentMs;
}

/**
 * The check every scenario that speaks makes once its request's speech has arrived: that the sound
 * is the request's file, not Chrome's own fake tone (see {@link speechFollowedSilence}), judged by
 * the timing of the page that placed the call. The default is the companion page's.
 */
export function requestAudioCheck(
  audio: { readonly firstPacketMs: number | null; readonly firstVoicedMs: number | null; readonly voicedAt: readonly VoicedPacket[] },
  timing: RequestAudioTiming = REQUEST_AUDIO["companion-page"],
): Check {
  return {
    name: "the voiced audio is the request's file, not Chrome's own fake tone",
    ok: speechFollowedSilence(audio, timing.minSilentMs),
    evidence: `first packet at ${String(audio.firstPacketMs)} ms, sound (${String(SUSTAINED_VOICED_PACKETS)} voiced packets in a row) from ${String(sustainedVoiceStart(audio.voicedAt)?.ms ?? "never")} ms, first single voiced packet at ${String(audio.firstVoicedMs)} ms (the file's words start ${String(timing.leadMs / 1000)} s in; at least ${String(timing.minSilentMs / 1000)} s of silent packets must come first)`,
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

/**
 * How late the user's speech reached the bridge for one handed-over request, from its own
 * telemetry. `caughtMs` is when the last fragment that arrived during the bridge's wait for the
 * turn to end came in (`request.settled`), in ms after the delegation; null when none did.
 * `firstMissedMs` is when the first fragment of the request's own words came after it was cut
 * without them (`request.late-speech`, once per request); null when none did. The user talking
 * on after the cut is not a missed word.
 */
export interface FinalWordLag {
  readonly request: string;
  readonly caughtMs: number | null;
  readonly firstMissedMs: number | null;
  /** How long the bridge held the request for the turn to end; zero when it did not wait. */
  readonly waitedMs: number;
  /** Whether the wait reached its cap rather than a quiet window. */
  readonly capped: boolean;
}

/** One {@link FinalWordLag} per request the bridge handed over, in hand-over order. */
export function finalWordLags(events: readonly LoggedEvent[]): FinalWordLag[] {
  const lags: FinalWordLag[] = [];
  for (const handed of events) {
    if (handed.kind !== "request.handed-over" || handed.request === undefined) continue;
    const id = handed.request;
    const settled = events.find((e) => e.kind === "request.settled" && e.request === id)?.data as
      | { waitedMs?: unknown; lastFragmentMs?: unknown; capped?: unknown }
      | undefined;
    const missed = (events.find((e) => e.kind === "request.late-speech" && e.request === id)?.data as { sinceDelegationMs?: unknown } | undefined)?.sinceDelegationMs;
    lags.push({
      request: id,
      caughtMs: typeof settled?.lastFragmentMs === "number" ? settled.lastFragmentMs : null,
      firstMissedMs: typeof missed === "number" ? missed : null,
      waitedMs: typeof settled?.waitedMs === "number" ? settled.waitedMs : 0,
      capped: settled?.capped === true,
    });
  }
  return lags;
}

/** One report line for {@link finalWordLags}. */
export function describeLags(lags: readonly FinalWordLag[]): string {
  if (lags.length === 0) return "final-word lag: no request handed over";
  const ms = (v: number | null): string => (v === null ? "none" : `${String(v)} ms`);
  return `final-word lag: ${lags
    .map((l) => `${l.request} waited ${String(l.waitedMs)} ms${l.capped ? " (capped)" : ""}, last caught ${ms(l.caughtMs)}, first missed ${ms(l.firstMissedMs)}`)
    .join("; ")}`;
}

/**
 * Whether a stale-reply run reached the situation it tests, and if not why.
 *
 * The situation: Claude's `say` for request A is written while request B, handed over already,
 * still waits unseen by the session. It is not reached when A's turn ended without a `say` for A
 * (B was then answered alone in the next turn), or when B was taken up before A's `say`. Either
 * way no stale reply could exist, so a missing `request.reply-stale` says nothing about the bridge
 * and the run must report the setup, not the stale check.
 */
export type StaleSituation = { readonly reached: true } | { readonly reached: false; readonly why: string };

/** Judges {@link StaleSituation} from the run's events for requests `a` and `b`. */
export function staleSituation(events: readonly LoggedEvent[], a: string, b: string): StaleSituation {
  const handedOver = events.find((e) => e.kind === "request.handed-over" && e.request === b);
  const taken = events.find((e) => e.kind === "request.taken-up" && e.request === b);
  const say = events.find((e) => e.kind === "tool.say.received" && e.request === a);
  if (handedOver === undefined) return { reached: false, why: "B was never handed over" };
  if (say === undefined) {
    const ended = events.find((e) => e.kind === "request.turn-ended" && e.request === a);
    return { reached: false, why: ended === undefined ? "A's turn wrote no say before the run looked" : "A's turn ended before it said anything" };
  }
  if (say.seq < handedOver.seq) return { reached: false, why: "A's say came before B was handed over" };
  if (taken !== undefined && taken.seq < say.seq) return { reached: false, why: "B entered the session before A's say" };
  return { reached: true };
}
