/**
 * A spoken request handed over while the session is busy with a turn typed in its terminal is
 * told to the voice model as queued, not as being worked on; the model is told when it starts.
 *
 * One call, two requests. The control comes first, handed over to an idle session: the voice model
 * gets the "working on it" note and no started note. Then a turn is typed into the scratch
 * session's terminal (one long Bash `sleep`), and while it runs a second request is delegated:
 * the model gets the queued note and no "working on it" note, the request enters only after the
 * typed turn's Stop (`request.queued-behind-turn`, then `request.entered`), the started note
 * follows once, and Claude's reply is voiced as usual.
 *
 * The stand-in's acknowledgement follows the note the way the real model is told to: the queued
 * note yields the queued line, any other note the ordinary one. That checks the bridge's side of
 * the contract (which note and which phrase reach the model), not the real model's wording, which
 * only Tier B could. The phrases come from the checkout under test, never from a copy here.
 *
 * Tier A only: the question for the real model is its wording, and this scenario does not ask it.
 */
import { loadHandoverPhrases, type HandoverNotePhrases } from "../harness/handover-phrases.js";
import { requestAudioCheck } from "../harness/run-checks.js";
import { exec } from "../harness/system.js";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";
import type { RecordedCommand } from "../harness/voice-stand-in.js";

const FIRST_UTTERANCE = "What branch is this checkout on?";
const SECOND_UTTERANCE = "And which branch is this checkout on, once more?";

/** The turn typed at the terminal: long enough that the second request is handed over inside it. */
const TYPED_TURN = "Run exactly one Bash command, sleep 20, with no other tool. When it finishes, reply with the single word finished.";

/** The ordinary acknowledgement the stand-in speaks for a request that is being worked on. */
const ORDINARY_ACKNOWLEDGEMENT = "On it.";

const THINKING = "session.thinking.append";

/** The notes (thinking appends) the voice model received for one request, in order. */
function notesFor(ctx: ScenarioContext, request: string): RecordedCommand[] {
  return (ctx.standIn?.record.commands ?? []).filter((c) => c.type === THINKING && c.delegationId === request);
}

/** Whether a note holds a phrase; a missing phrase table matches nothing (checks of absence also require the table). */
function has(note: RecordedCommand, phrase: string | undefined): boolean {
  return phrase !== undefined && note.content?.includes(phrase) === true;
}

/**
 * What the stand-in speaks after reading a hand-over note, as the real model's instructions tell it
 * to: the queued line for a queued note, the ordinary one otherwise.
 */
function acknowledgementFor(note: RecordedCommand, phrases: HandoverNotePhrases | null): string {
  return phrases !== null && has(note, phrases.queued) ? phrases.queuedAcknowledgement : ORDINARY_ACKNOWLEDGEMENT;
}

const queuedHandover: Scenario = {
  name: "queued-handover",
  summary: "A request handed over during a turn typed in the terminal is told to the voice model as queued, then as started, once.",
  tiers: ["A"],
  utterance: FIRST_UTTERANCE,
  say: "cli",
  caller: "companion-page",
  allowedTools: ["Bash(git branch:*)", "Bash(git rev-parse:*)", "Bash(git status:*)", "Bash(sleep:*)", "Bash(vox say:*)"],
  timeoutMs: 300_000,
  async run(ctx) {
    const standIn = ctx.standIn;
    if (standIn === null) throw new Error("queued-handover runs in Tier A only");
    const branch = (await exec("git", ["branch", "--show-current"], { cwd: ctx.sessionCwd })).trim();
    const phrases = await loadHandoverPhrases(ctx.checkout);
    ctx.check("the checkout under test defines the hand-over note phrases", phrases !== null, phrases === null ? "no HANDOVER_NOTE_PHRASES in the checkout's handover-notes module" : JSON.stringify(phrases));
    await ctx.startCall();

    // The request's words must reach the model before it "hears" them.
    const voiced = await standIn.waitForSpeech(50, 30_000);
    ctx.check("the request's speech reached the voice model over WebRTC", voiced >= 50, `${String(voiced)} voiced RTP packets received`);
    const audio = requestAudioCheck(standIn.record.audio);
    ctx.check(audio.name, audio.ok, audio.evidence);

    // Control: the session is idle, so the note is the ordinary one and nothing is ever "started".
    standIn.userSays(FIRST_UTTERANCE);
    const idle = standIn.delegate();
    const idleNote = await standIn.waitFor("a hand-over note for the idle request", () => notesFor(ctx, idle)[0]);
    ctx.check("control: the idle request's note says it is being worked on", has(idleNote, phrases?.working), JSON.stringify(idleNote.content));
    ctx.check("control: the idle request's note does not say it is queued", phrases !== null && !has(idleNote, phrases.queued), `phrase: ${phrases?.queued ?? "(unknown)"}`);
    const idleAck = acknowledgementFor(idleNote, phrases);
    ctx.check("control: the line the model would speak is not the queued line", phrases !== null && idleAck !== phrases.queuedAcknowledgement, JSON.stringify(idleAck));
    standIn.voiceSays(idleAck);
    const idleReply = await standIn.waitForCommand("the idle request's reply", (c) => c.type === "session.commentary.append" && c.delegationId === idle);
    standIn.voiceSays(idleReply.content ?? "");
    await ctx.waitForEvent("the idle request's turn to end", (e) => e.kind === "request.answered" && e.request === idle);
    ctx.check("control: no started note followed the idle request", phrases !== null && !notesFor(ctx, idle).some((n) => has(n, phrases.started)), `${String(notesFor(ctx, idle).length)} notes`);

    // The session is idle now; give it a turn of the user's own, and hand a request over inside it.
    await ctx.session.type(TYPED_TURN);
    const typed = await ctx.waitForEvent("the typed turn to start", (e) => e.kind === "session.prompt-submitted" && (e.data as { spoken?: unknown }).spoken === false);
    ctx.check("a turn typed in the terminal is running", true, `${typed.kind}: ${typed.msg}`);

    standIn.userSays(SECOND_UTTERANCE);
    const queued = standIn.delegate();
    const queuedNote = await standIn.waitFor("a hand-over note for the queued request", () => notesFor(ctx, queued)[0]);
    ctx.check("the queued request's note says it is queued", has(queuedNote, phrases?.queued), JSON.stringify(queuedNote.content));
    ctx.check("no \"working on it\" note was sent for the queued request", phrases !== null && !notesFor(ctx, queued).some((n) => has(n, phrases.working)), `phrase: ${phrases?.working ?? "(unknown)"}`);
    const queuedAck = acknowledgementFor(queuedNote, phrases);
    ctx.check("the line the model would speak is the queued line", phrases !== null && queuedAck === phrases.queuedAcknowledgement, JSON.stringify(queuedAck));
    standIn.voiceSays(queuedAck);
    ctx.check("the request has not entered the session while the typed turn runs", !ctx.bridge.events.some((e) => e.kind === "request.entered" && e.request === queued), "no request.entered yet");

    // It waits for the typed turn's Stop, then enters; the started note follows, once.
    const behind = await ctx.waitForEvent("the request to be queued behind the typed turn", (e) => e.kind === "request.queued-behind-turn" && e.request === queued, 90_000);
    const entered = await ctx.waitForEvent("the queued request to enter", (e) => e.kind === "request.entered" && e.request === queued, 90_000);
    ctx.check("the request entered only after the typed turn's Stop", behind.seq < entered.seq && typed.seq < behind.seq, `prompt-submitted #${String(typed.seq)}, queued-behind-turn #${String(behind.seq)}, entered #${String(entered.seq)}`);
    const started = await standIn.waitFor("the started note", () => notesFor(ctx, queued).find((n) => has(n, phrases?.started)));
    ctx.check("the started note followed the queued note", notesFor(ctx, queued).indexOf(started) > notesFor(ctx, queued).indexOf(queuedNote), `notes: ${String(notesFor(ctx, queued).length)}`);

    const reply = await standIn.waitForCommand("the queued request's reply to speak", (c) => c.type === "session.commentary.append" && c.delegationId === queued);
    ctx.check("Claude's reply to the queued request was voiced", reply.content?.includes(branch) === true, `commentary for ${queued}: ${JSON.stringify(reply.content)}`);
    standIn.voiceSays(reply.content ?? "");
    await ctx.waitForEvent("the queued request's turn to end", (e) => e.kind === "request.answered" && e.request === queued);
    const startedCount = notesFor(ctx, queued).filter((n) => has(n, phrases?.started)).length;
    ctx.check("the started note was sent exactly once", startedCount === 1, `${String(startedCount)} started notes`);
    await ctx.hangUp();
  },
};

export default queuedHandover;
