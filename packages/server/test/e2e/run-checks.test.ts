/**
 * The checks the call loop makes on every run: no reply token reaches the voice model, the
 * microphone carried the request's file rather than Chrome's own tone, and which `say` path
 * answered, read from the bridge's `request.tool-used` events.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { describe, expect, it } from "vitest";
import { REQUEST_AUDIO, staleSituation, SUSTAINED_VOICED_PACKETS, permissionStall, replyTokensIn, requestAudioCheck, sayPathsUsed, speechFollowedSilence, sustainedVoiceStart } from "../../e2e/harness/run-checks.js";
import { noteAudioPacket, userSpeechSpan, type AudioRecord } from "../../e2e/harness/voice-stand-in.js";
import type { GuardRecord } from "../../e2e/harness/port-guard.js";
import type { LoggedEvent } from "../../src/observability/events.js";

describe("reply tokens reaching the voice model", () => {
  it("finds a token in any message, naming where and how long, never the token", () => {
    const found = replyTokensIn(['{"type":"session.commentary.append","content":"ok"}', '{"content":"use vrt_abc-DEF_123 to answer"}']);
    expect(found).toEqual(["message 1: vrt_… (15 chars)"]);
    expect(found.join()).not.toContain("abc");
  });

  it("finds none in clean messages", () => {
    expect(replyTokensIn(["hello", '{"instructions":"be brief"}'])).toEqual([]);
  });
});

/** The stand-in's record of a microphone stream of these payload sizes, one packet every 20 ms. */
function streamOf(sizes: readonly number[], startMs = 8688): AudioRecord {
  const audio: AudioRecord = { packets: 0, bytes: 0, voiced: 0, firstPacketMs: null, firstVoicedMs: null, leadingSizes: [], voicedAt: [] };
  sizes.forEach((bytes, i) => {
    noteAudioPacket(audio, bytes, startMs + i * 20);
  });
  return audio;
}

/** Opening packet sizes a real run recorded (what-branch-mcp, run of 2026-11-10 19:09), then more silence. */
const RECORDED_OPENING = [48, 47, 48, 52, 46, 44, 41, 43, 39, 41, 40, 39, 42, 45, 43, 41, 42, 44, 44, 42];
const silence = (n: number): number[] => Array.from({ length: n }, (_, i) => 38 + (i % 9));
const speech = (n: number): number[] => Array.from({ length: n }, (_, i) => 75 + (i % 25));

describe("the request's speech", () => {
  it("counts as the file's when sound follows the leading silence", () => {
    expect(speechFollowedSilence(streamOf([...RECORDED_OPENING, ...silence(553), ...speech(90)]))).toBe(true);
  });

  // Bug: one opening packet a few bytes over the voiced threshold read as sound at once, and a run
  // whose request audio was right failed as if Chrome had played its fallback tone.
  it("takes one loud opening packet in the silence for silence", () => {
    const opening = [...RECORDED_OPENING];
    opening[1] = 75;
    const audio = streamOf([...opening, ...silence(553), ...speech(90)]);
    expect(audio.firstVoicedMs).toBe(8708);
    expect(speechFollowedSilence(audio)).toBe(true);
  });

  it("takes a few loud packets scattered through the silence for silence", () => {
    const quiet = silence(553).map((bytes, i) => (i % 50 === 0 ? 70 : bytes));
    expect(speechFollowedSilence(streamOf([...RECORDED_OPENING, ...quiet, ...speech(90)]))).toBe(true);
  });

  // Bug: the record kept only the first 100 voiced packets, so more than 100 stray loud packets in
  // the leading silence pushed the request's words out of it and the check failed a good run.
  it("still finds the request's words after more than a hundred stray loud packets in the silence", () => {
    const quiet = silence(553).map((bytes, i) => (i % 3 === 0 ? 70 : bytes));
    const audio = streamOf([...RECORDED_OPENING, ...quiet, ...speech(90)]);
    expect(audio.voicedAt.length).toBeGreaterThan(100 + SUSTAINED_VOICED_PACKETS);
    expect(speechFollowedSilence(audio)).toBe(true);
  });

  it("stops recording voiced packets once it holds where sound starts", () => {
    const audio = streamOf([...silence(600), ...speech(500)]);
    expect(audio.voicedAt).toHaveLength(SUSTAINED_VOICED_PACKETS);
    expect(audio.voiced).toBe(500);
  });

  it("still fails a tone that is voiced from the first packet on, as Chrome's fallback is", () => {
    expect(speechFollowedSilence(streamOf(speech(700)))).toBe(false);
  });

  it("still fails sound that starts well before the file's words would", () => {
    expect(speechFollowedSilence(streamOf([...silence(100), ...speech(600)]))).toBe(false);
  });

  // Bug: the phone page opens its microphone as it loads, and media flows only once the mailbox
  // has carried its offer and answer, so part of the file's pause was gone before the first
  // packet. A run whose words arrived 6.5 s after its first packet failed as if they were the
  // fallback tone, and one whose exchange outlasted the 12 s pause never heard the words at all.
  it("takes words 6.5 s after the first packet for the file's on a phone page, though not on the companion page", () => {
    const audio = streamOf([...RECORDED_OPENING, ...silence(305), ...speech(90)]);
    expect(speechFollowedSilence(audio, REQUEST_AUDIO["phone-link"].minSilentMs)).toBe(true);
    expect(speechFollowedSilence(audio, REQUEST_AUDIO["companion-page"].minSilentMs)).toBe(false);
  });

  it("judges the request audio check by the timing of the page that placed the call", () => {
    const audio = streamOf([...RECORDED_OPENING, ...silence(305), ...speech(90)]);
    const phone = requestAudioCheck(audio, REQUEST_AUDIO["phone-link"]);
    expect(phone.ok).toBe(true);
    expect(phone.evidence).toContain("words start 30 s in; at least 2 s of silent packets");
    expect(requestAudioCheck(audio).ok).toBe(false);
  });

  // The fallback tone as a run recorded it: a short quiet opening, then sound from 720 ms after the
  // first packet. That is under the phone page's required 2 s of silence, so it must still fail.
  it("still fails the fallback tone on a phone page, with sound starting 720 ms after the first packet", () => {
    const audio = streamOf([...RECORDED_OPENING, ...silence(16), ...speech(700)]);
    const start = sustainedVoiceStart(audio.voicedAt);
    expect(start === null ? null : start.ms - (audio.firstPacketMs ?? 0)).toBe(720);
    expect(speechFollowedSilence(audio, REQUEST_AUDIO["phone-link"].minSilentMs)).toBe(false);
  });

  it("gives the phone page a pause that outlasts the slowest mailbox exchange seen, with the required silence to spare", () => {
    const slowestExchangeMs = 12_000;
    const phone = REQUEST_AUDIO["phone-link"];
    expect(phone.leadMs - slowestExchangeMs).toBeGreaterThanOrEqual(phone.minSilentMs * 2);
  });

  it("does not count when nothing voiced arrived, or no run of voiced packets", () => {
    expect(speechFollowedSilence(streamOf(silence(700)))).toBe(false);
    expect(speechFollowedSilence(streamOf([...silence(600), ...[75, 40].flatMap((b) => Array<number>(5).fill(b))]))).toBe(false);
  });

  it("finds where a run of voiced packets starts", () => {
    expect(sustainedVoiceStart(streamOf([70, 40, ...speech(10)]).voicedAt)).toEqual({ index: 2, ms: 8728, bytes: 75 });
    expect(sustainedVoiceStart(streamOf(speech(SUSTAINED_VOICED_PACKETS - 1)).voicedAt)).toBeNull();
  });
});

function toolUsed(request: string, summary: string): LoggedEvent {
  return { v: 1, ts: "2026-11-10T10:00:00.000Z", seq: 0, run: "r", level: "info", src: "router", kind: "request.tool-used", msg: `Claude ${summary}`, request, data: { summary } } as unknown as LoggedEvent;
}

describe("which say path answered", () => {
  it("reads the MCP tool from its summary", () => {
    expect(sayPathsUsed([toolUsed("r1", "ran `git branch --show-current`"), toolUsed("r1", "used vox say")], "r1")).toEqual(["mcp"]);
  });

  it("reads vox say on the command line from a Bash summary", () => {
    expect(sayPathsUsed([toolUsed("r1", 'ran `vox say "This is call-loop."`')], "r1")).toEqual(["cli"]);
    expect(sayPathsUsed([toolUsed("r1", "ran `./packages/server/bin/vox say hi`")], "r1")).toEqual(["cli"]);
  });

  it("reports both when both answered, and only the request's own", () => {
    const events = [toolUsed("r1", "used vox say"), toolUsed("r1", "ran `vox say hi`"), toolUsed("r2", "used vox say")];
    expect(sayPathsUsed(events, "r1")).toEqual(["cli", "mcp"]);
    expect(sayPathsUsed([toolUsed("r2", "used vox say")], "r1")).toEqual([]);
  });

  it("does not take another vox subcommand for say", () => {
    expect(sayPathsUsed([toolUsed("r1", "ran `vox doctor`")], "r1")).toEqual([]);
  });
});

function hookArrived(hook: string): LoggedEvent {
  return { v: 1, ts: "2026-11-10T10:00:00.000Z", seq: 0, run: "r", level: "info", src: "hooks", kind: "hooks.received", msg: `${hook} hook from the bound session`, data: { hook, bound: true, suppressed: 0 } } as unknown as LoggedEvent;
}

function guarded(tool: string, input: string, allow = true): GuardRecord {
  return { event: "PreToolUse", sessionId: "s", toolUseId: `t-${input}`, tool, input, allow, reason: allow ? null : "refused" };
}

describe("a run stalled on a permission prompt", () => {
  // Bug: a session that wrote `b=$(git branch …); vox say …`, which no allow rule matches, sat at a
  // permission prompt, and the run only reported a timeout waiting for say.
  it("names the call the session was asking about", () => {
    const log = [guarded("Bash", "git status"), guarded("Bash", 'b=$(git branch --show-current); vox say --reply-token vrt_… "On $b."')];
    expect(permissionStall([hookArrived("post-tool-use"), hookArrived("permission-request")], log)).toEqual({
      tool: "Bash",
      input: 'b=$(git branch --show-current); vox say --reply-token vrt_… "On $b."',
    });
  });

  it("skips calls the guard refused, which never reach a prompt", () => {
    expect(permissionStall([hookArrived("permission-request")], [guarded("Bash", "ls"), guarded("Bash", "VOX_PORT=7331 vox say", false)])).toEqual({ tool: "Bash", input: "ls" });
  });

  it("is none when the session asked for no permission", () => {
    expect(permissionStall([hookArrived("stop")], [guarded("Bash", "ls")])).toBeNull();
  });
});

describe("when the stand-in says the user spoke", () => {
  // Bug: every fragment was backdated by 2 s, so words said just after a cut were logged as the
  // cut request's late speech (stale-reply).
  it("is the instant the scenario says the words, not earlier", () => {
    expect(userSpeechSpan(30_000)).toEqual({ start_ms: 30_000, end_ms: 30_000 });
  });

  it("spans the time the scenario says the words took, never before the call began", () => {
    expect(userSpeechSpan(30_000, 1500)).toEqual({ start_ms: 28_500, end_ms: 30_000 });
    expect(userSpeechSpan(500, 1500)).toEqual({ start_ms: 0, end_ms: 500 });
  });
});

/** A run's event at position `seq`, as the stale-reply scenario reads it. */
function at(seq: number, kind: string, request: string): LoggedEvent {
  return { v: 1, ts: "2026-11-10T10:00:00.000Z", seq, run: "r", level: "info", src: "router", kind, msg: kind, request, data: {} } as unknown as LoggedEvent;
}

describe("the stale-reply situation under test", () => {
  // Bug: when the model ended A's turn without a say, B was answered alone and the scenario blamed
  // the stale check ("no request.reply-stale for A") for a situation that never happened.
  it("is not reached when A's turn ends without a say before B enters", () => {
    const events = [at(1, "request.handed-over", "A"), at(2, "request.handed-over", "B"), at(3, "request.turn-ended", "A"), at(4, "request.taken-up", "B"), at(5, "tool.say.received", "B")];
    const verdict = staleSituation(events, "A", "B");
    expect(verdict).toEqual({ reached: false, why: "A's turn ended before it said anything" });
  });

  it("is not reached when B entered the session before A's say", () => {
    const events = [at(1, "request.handed-over", "A"), at(2, "request.handed-over", "B"), at(3, "request.taken-up", "B"), at(4, "tool.say.received", "A")];
    expect(staleSituation(events, "A", "B")).toEqual({ reached: false, why: "B entered the session before A's say" });
  });

  it("is reached when A's say comes while B waits", () => {
    const events = [at(1, "request.handed-over", "A"), at(2, "request.handed-over", "B"), at(3, "tool.say.received", "A"), at(4, "request.turn-ended", "A"), at(5, "request.taken-up", "B")];
    expect(staleSituation(events, "A", "B")).toEqual({ reached: true });
  });

  it("is not reached when B was never handed over", () => {
    expect(staleSituation([at(1, "request.handed-over", "A"), at(2, "tool.say.received", "A")], "A", "B")).toEqual({ reached: false, why: "B was never handed over" });
  });
});
