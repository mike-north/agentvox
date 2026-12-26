/**
 * The delegation router is the brain of Agent Vox. It sits between three parties and owns
 * all cross-party state. Closing it cancels its timers and ends its work; subsequent inputs
 * and asynchronous continuations have no effect:
 *
 *  - GPT-Live (voice): emits delegations and transcripts; accepts thinking/commentary/instruction
 *    appends.
 *  - The agent (work): receives spoken requests through the bound session's
 *    {@link AgentAdapter}, which owns how they reach the session and the envelope they travel in
 *    (the router supplies the request and its originating call identity); reports back as data-only
 *    {@link AgentEvent}s (turns, tools, permission holds, idleness, notices, `say`, requests taken
 *    up or dropped, and changes to its description such as the session going away). The server
 *    tells the router when it binds a session anew. The adapter supplies delivery decisions and
 *    wording. The router owns the ledger, its timers and when voice notes are sent.
 *  - The browser companion (eyes): receives status and captions.
 *
 * Invariants:
 *  - The user's raw speech is never parsed for consent or cancellation. Only the voice model's own
 *    spoken trigger phrases (see `openai/prompt.ts` and `core/triggers.ts`) resolve a permission,
 *    stop the agent, or hang up the call. A phrase it quotes or says as a question resolves nothing.
 *  - A trigger phrase counts only when the user has spoken since the voice model could last have
 *    been steered without them: since the pending permission's question was put to it, or since
 *    the call began. The model's words alone are never enough, since text that reached the model
 *    (a `say`, a tool name, a command) could have prompted them. Whether the user spoke is read
 *    only from the fact that a fragment of their speech was transcribed, never from what it says.
 *    Standby releases pending decisions to the terminal. In the first exchange after wake, only
 *    a user turn starting after the model's question on the shared audio clock can back a verdict.
 *  - Text the agent asks the voice model to speak, and the excerpt of a turn that ended without a
 *    `say`, never contains a trigger phrase or the pending codeword, and while a permission
 *    waits for the user's answer the agent's replies are held, not spoken; they play in order once
 *    it is settled, with the request attribution and original request words they had when held,
 *    and are dropped if the call or the binding ends first (a reply held when a call dropped is
 *    kept for the next call, like one the model never began). A held reply is never reported
 *    spoken unless it was handed to the voice model.
 *  - Text from outside the bridge (a tool name, a command, the agent's final text) enters an append
 *    to the voice model only bounded and flattened to one line, and never in the append that
 *    carries the codeword.
 *  - No append to the voice model holds a reply token or part of one: text from outside the
 *    bridge is masked to `vrt_…` before it is cut to length (a cut inside a token would leave its
 *    start where no later mask finds it), and every append is masked again on its way out.
 *  - Spoken requests queue; none replaces another. Each is handed over the moment it is spoken
 *    (once the user's turn has ended, when the delegation fell inside it, or once its words have
 *    arrived, when none had; see {@link SpeechSettleTimings}) and tracked by id in the delivery ledger
 *    (`bridge/request-ledger.ts`) until it ends `answered` or `undelivered`, or, when the bridge
 *    is re-bound after the session took it up or after its adapter handed it over beyond recall,
 *    or a claimed prompt exhausts its start bound, `stopped-following`: the session has it, and
 *    the bridge no longer follows it. Nothing is superseded or forgotten, not even when the
 *    call ends.
 *  - Every word the user said reaches exactly one request: a fragment that arrives after its
 *    request was cut goes to the next one, never nowhere, and that one tells the agent which
 *    earlier request the words carry on, so they are not acted on alone. When words that belonged to
 *    a request arrive after it was handed over and no delegation takes them, the voice model is told
 *    the agent lacks them. A
 *    delegation that brings no words of its
 *    own, close to a turn whose words a request still in flight claimed, is that request delegated
 *    again: nothing new is handed over, and the voice model is told the request is already with
 *    the agent. One further from any turn waits for its words, which may still be in transit; if
 *    none arrive, the voice model is asked to have the user repeat it.
 *  - A delegation belongs to the binding it arrived in: one still waiting for the user's turn to
 *    end when the bridge is re-bound is never handed to the session bound since, and the voice
 *    model is told it may not have run, as for a request in flight at the re-bind that the
 *    previous binding's adapter could still take back.
 *  - A delegation belongs to the call it arrived in. If that call ends before its request is cut, the
 *    request is still handed over, with that call's words only: speech from the next call is never
 *    added to it, and nothing about it is said on the next call.
 *  - A re-bind withdraws through the adapter of the binding it ends, never the one bound since:
 *    only that adapter knows whether a request it holds can still be taken back, or was handed
 *    over and runs in that session anyway.
 *  - Requests carried through a session clear keep their original words for reply tracking.
 *  - A stop belongs to the binding where it began. If its interrupt or fallback message finishes
 *    after the binding changes, its outcome cannot close a turn or withdraw work in the binding
 *    now current.
 *  - The last request a binding reports ended in that binding: a newly bound session starts with
 *    none, so no request of the previous session, nor how the re-bind ended it, reaches its state,
 *    not even in a state published while the bind is under way.
 *  - Handing over a request does not establish take-up. The adapter decides if confirmation has
 *    a deadline and what the available evidence means at expiry. The router records the outcome
 *    and tells the voice model what is known, including when the host may still start work later.
 *  - Only the end of a turn answers a request. A request belongs to the turn that took it up
 *    (the agent may fold a prompt queued mid-turn into the running turn, so one turn can take up
 *    several); that turn's Stop answers them all. A `say` never does: the agent may speak mid-turn,
 *    to ask a question or report progress, and keep working.
 *  - The agent's words, tools and permission requests belong to the current turn's most recently
 *    taken-up request. A request still waiting behind the turn is never their target, and a held
 *    permission keeps the request it was asked for.
 *  - No append is keyed to a request spoken in a call that has since ended: the voice session
 *    that delegated it is gone, and the next one never knew it.
 *  - Nothing the router holds outlives what it belongs to. The session counts as busy only until
 *    its turn visibly ends (Stop, an interrupt, an idle notification, a re-bind, the session
 *    going away, or a long silence); a re-bind or an unreachable session ends what was in flight
 *    there; a permission held for a voice verdict is released to the terminal once no voice can
 *    answer it or the agent stops waiting for one.
 *  - At most one permission request is pending at a time; a second one falls through to the
 *    terminal immediately, and so does one that arrives while no voice session is up.
 *  - A permission question never cuts off a reply being spoken: the voice model drops what it is
 *    saying to ask one sent mid-speech, so the question waits for that reply to finish (for a
 *    capped time) and only speech after it is put can answer it.
 *  - Nothing the agent produces is spoken verbatim except what it passes to `say`.
 *  - A `say` is never taken as heard on the voice model's acceptance alone. A reply the agent wrote
 *    while a newer spoken request waited is sent framed with the user's words since; every reply
 *    is followed until the model speaks it (`core/reply-tracker.ts`), and one never spoken while
 *    the call is up is offered once more, framed as it was first sent (as possibly out of date,
 *    or with what the user said since), held like any reply while a permission waits. One whose
 *    append the provider refused is offered once more at once, since the model never received it;
 *    a refused reply that then ends unheard while the call is up is reported to its caller, once
 *    (one cued in standby is reported on its refusal instead, and not offered again). One the
 *    permission question cut into, sent while the model was still telling it short of its end,
 *    is offered once more framed as cut, unless the user had spoken over it. A reply replaced by
 *    a newer one for the same request is never offered again. A reply a dropped call ended on
 *    (an end the user did not choose, as the bridge classifies it; not a hang-up, a replacement
 *    or a handoff), whether the model had been sent it or it was still held behind a permission
 *    question, is kept, the latest only and in memory, and offered on the next call to the
 *    same session once it is ready, framed as left by the drop, perhaps heard only in part and
 *    possibly out of date; that offer counts as its second, so no reply is offered more than
 *    twice across drops, not counting a first offer the provider refused. A newer reply (sent
 *    during a call or between calls), a bind to another session or the user ending the
 *    conversation lets it go. The verdicts are recorded at debug level, never spoken, and shown
 *    only for a cued or refused reply.
 *  - Appends to the voice model are kept short (well under the 500-token cap).
 *  - Texts for the voice model and the agent name the user only by the name the current call
 *    carries (see `core/user-name.ts`), and say "the user" when it carries none.
 */
import { SerialQueue } from "../util/serial-queue.js";
import { truncate } from "../util/text.js";
import { optional } from "../util/optional.js";
import { errorMessage } from "../util/error-message.js";
import type {
  DelegationCreatedEvent,
  InputTranscriptDeltaEvent,
  OutputTranscriptDeltaEvent,
} from "openai/resources/live/live";
import { EarlyOutcomeWords } from "../observability/early-outcome-words.js";
import { redact } from "../observability/redact.js";
import { buildRecap, buildWorkBrief, possibleQuestion, WORK_BRIEF_REPORTS, type GapFacts } from "./recap.js";
import { composeExchange } from "./exchange.js";
import { CODEWORDS, pickCodeword } from "./codewords.js";
import { SentenceSplitter, codewordsHeard, containsCodeword, containsTriggerPhrase, detectTrigger, findTriggerMention, nameTriggerPhrases, type StampedSentence, type Trigger } from "./triggers.js";
import { TranscriptAssembler, type DelegationMark, type RequestCut } from "./turns.js";
import { DEFAULT_REPLY_HEARD_WINDOW_MS, ReplyTracker, type ReplyVerdict, type TrackedReply } from "./reply-tracker.js";
import { MICROPHONE_LOST_NOTE } from "./microphone-notes.js";
import {
  MAX_ACTION_DESCRIPTION_CHARS,
  MAX_SESSION_LABEL_CHARS,
  MAX_TOOL_NAME_CHARS,
  permissionPhraseInstructions,
  permissionQuestionInstructions,
  cutReplyCommentary,
  droppedReplyCommentary,
  reofferedReplyCommentary,
  staleReplyCommentary,
  reportedText,
  untrustedText,
  voiceUser,
} from "../openai/prompt.js";
import { addressee, type Addressee } from "./user-name.js";
import type {
  AgentEvent,
  DeliveryState,
  EndedDelivery,
  MovedFrom,
  MovedRequestStatus,
  PermissionDecision,
  SurfaceEventBody,
  VoiceCommand,
} from "@agtvox/contracts";
import type { AgentAdapter, AgentPhrasebook, DeliveryPolicy, HandoverFacts, SettlementNotice, SettlementReason } from "../bridge/agent-adapter.js";
import { RequestLedger, type EndedState, type RequestRecord, type RequestTransition } from "../bridge/request-ledger.js";
import { maskReplyTokens, type CorrelationIds, type SayOutcome } from "@agtvox/contracts";
import type { EmitInput, EntrySource, EventKind, EventSink, TriggerIgnoredWhy, UndeliveredReason } from "../observability/events.js";

/**
 * The binding a bind replaces, as the router ends its requests: the session's label, as surfaces
 * name it, and its still-open adapter, which can classify and retire its pending requests.
 */
export interface EndingBinding {
  readonly label: string;
  readonly adapter: Pick<AgentAdapter, "deliveryPolicy">;
}

/** Everything the router needs from the outside world, injected so it is testable in isolation. */
export interface DelegationRouterDeps {
  /**
   * The adapter for the bound agent session, or null while nothing is bound. Read at each use, so
   * a re-bind is followed. Through it the router posts spoken requests (handed over, not yet taken
   * up: the router still waits for the session to confirm), withdraws one nothing confirmed so a
   * late claim cannot run it, posts the queued stop message, interrupts a turn, and gives a held
   * permission its verdict.
   */
  readonly agent: () => AgentAdapter | null;
  readonly unboundPhrases: AgentPhrasebook;
  readonly unboundDelivery: DeliveryPolicy;
  /** Hands an append to the live voice transport now; false if absent, connecting, closing or failed. */
  readonly sendVoice: (command: VoiceCommand) => boolean | string;
  /**
   * Ends the live call because the voice model spoke the hang-up phrase, by whichever path the
   * call is on (laptop page or phone). The agent's work in the terminal is left running.
   */
  readonly hangUp: () => Promise<void>;
  /** Called as soon as hang-up is accepted, before waiting for audio playout. */
  readonly onHangUpScheduled?: () => void;
  /** Pushes a surface event (a caption or a log line) to every connected surface. */
  readonly ui: (event: SurfaceEventBody) => void;
  /** Called whenever router-owned status changed; the server re-broadcasts a merged snapshot. */
  readonly onStatusChanged?: () => void;
  /** A note is waiting for speech to wake the call. */
  readonly onStandbyNote?: (appendId?: string) => void;
  /** A cued note's call-visible outcome. Unconfirmed replies also belong in their session's terminal. */
  readonly onStandbyNoteSettled?: (appendId: string, outcome: "voiced" | "append-rejected" | "not-heard", reply?: TrackedReply) => void;
  /**
   * A reply with a refused append ended unheard while the call was up: `append-rejected` when its
   * last offer was refused too, `not-heard` otherwise. Called at most once per reply, and never
   * for one {@link onStandbyNoteSettled} reported.
   */
  readonly onRefusedReplyUnheard?: (reply: TrackedReply, outcome: "append-rejected" | "not-heard") => void;
  /**
   * Called with a reply's text when a dropped call leaves it to be offered on the next call, once
   * per drop and only for the reply actually kept: the router decides it in one place, so the
   * server can tell the user the reply is not lost without deciding for itself.
   */
  readonly replyKept?: (text: string, requestId: string | null) => void;
  /**
   * Where the router records what it decided and why, one typed event per decision, with the
   * request and permission ids in scope. The caller adds the ids the router does not know (the
   * bound session, the call).
   */
  readonly emit?: EventSink;
  /**
   * Whether events may quote spoken text: the user's request, what the agent had spoken and what the
   * voice model said. Defaults to true; false (`VOX_LOG_TRANSCRIPT=off`) records only lengths.
   */
  readonly logTranscript?: boolean;
  /**
   * Whether the work brief may hold the terminal's own work: typed prompts, tool steps, busy or
   * idle state and questions in terminal replies. Defaults to false, when none of it is retained
   * for the brief, which then holds only spoken requests, `say` reports and permission state.
   */
  readonly briefTerminalWork?: boolean;
  /** Minimum spacing between tool-progress thinking appends. */
  readonly toolProgressThrottleMs?: number;
  /** Silence after the last assistant delta before the sentence buffer is flushed. */
  readonly quietFlushMs?: number;
  /** How long a permission stays voice-answerable before the terminal prompt takes over. */
  readonly permissionHoldMs?: number;
  /** Defaults to {@link DEFAULT_PERMISSION_QUESTION_WAIT_MS}. */
  readonly permissionQuestionWaitMs?: number;
  /** Defaults to {@link DEFAULT_REPLY_PAUSE_MS}. */
  readonly replyPauseMs?: number;
  /**
   * How long the session may stay idle after a request was handed over (or after the turn it
   * was queued behind ended) without reporting it taken up, before the router declares it lost.
   * Each request has its own window. The adapter supplies its default.
   */
  readonly deliveryConfirmMs?: number;
  /**
   * How long a session counted as busy may report nothing at all before the router stops
   * trusting that its turn is still running. The adapter supplies its default.
   */
  readonly busySilenceMs?: number;
  /** Clock and timer hooks, injectable for deterministic tests. */
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => () => void;
  /** Codeword source, injectable so tests can predict the approval phrase. */
  readonly pickCodeword?: (avoid: ReadonlySet<string>) => string;
  /**
   * How a delegation waits for the user's words before the request is cut and handed over: for
   * the last fragments of a turn it falls inside, or for the first ones when none has arrived.
   * Defaults to {@link DEFAULT_SPEECH_SETTLE}; a cap of 0 hands over at once.
   */
  readonly speechSettle?: SpeechSettleTimings;
  /**
   * Quiet time with no sign of a reply being spoken before it is judged unheard (see
   * `core/reply-tracker.ts`). Defaults to {@link DEFAULT_REPLY_HEARD_WINDOW_MS}.
   */
  readonly replyHeardWindowMs?: number;
}

/**
 * The wait between a delegation and its hand-over while the request's words may still be on
 * their way. GPT-Live places `offset_ms` where it decided to delegate, which can be inside the
 * user's last word, and that word's transcript fragment can only arrive after the delegation
 * event (the audio it describes was not yet spoken); a whole utterance's fragment can likewise
 * arrive after its delegation. A delegation that falls inside the user's turn waits until no
 * fragment has arrived for `quietMs`; one with no unclaimed words before it waits for its first
 * fragment, then the same quiet. Neither waits longer than `capMs` after the delegation. A
 * delegation with words of its own, after the user's turn has visibly ended (its last fragment
 * ended more than the turn gap before), is handed over at once.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations ("Transcript deltas")
 */
export interface SpeechSettleTimings {
  readonly quietMs: number;
  readonly capMs: number;
}

/**
 * Text the agent receives when the voice agent decided to stop it but no Escape path exists, naming
 * the call's user (`userName`, null when the call carries no name).
 */
export function queuedStopMessage(userName: string | null): string {
  return `[agentvox] ${addressee(userName).nameAtStart} asked you to stop. Stop what you are doing, leave the working tree in a safe state, and wait for instructions.`;
}

/** A permission request the router holds for the user's spoken answer, as others may see it. */
export interface HeldPermission {
  readonly requestId: string;
  readonly toolName: string;
  readonly description: string;
}

/**
 * What the router did with a reply the agent asked it to speak. `sent`: handed to the voice model now.
 * `no-live-call`: no voice session took it. `held-for-permission`: a permission is waiting for the
 * user's spoken answer, so the reply waits too and plays once that is settled, unless the call or
 * the binding ends first. `hold-full`: as many replies as the hold keeps are already waiting, so
 * this one is not spoken. `contains-trigger-phrase`: the text holds a phrase the bridge acts on when
 * the voice model speaks it, so it is not spoken.
 */
export type SayDisposition = Extract<
  SayOutcome,
  "sent" | "no-live-call" | "held-for-permission" | "hold-full" | "contains-trigger-phrase"
>;

/**
 * How a held reply ended: handed to the voice model, dropped unspoken and why, or kept for the
 * next call because the call dropped (the router has then told {@link DelegationRouterDeps.replyKept}).
 */
export type HeldSayFate =
  | { readonly kind: "sent" }
  | { readonly kind: "kept" }
  | { readonly kind: "dropped"; readonly reason: "call-ended" | "re-bound" | "no-live-call" };

/** A reply held while a permission waits, its original attribution, and who is told how it ended. */
interface HeldSay {
  readonly text: string;
  /**
   * What the reply needs to retain from when it was held: the request it answers and that
   * request's words (see {@link TrackedReply}), plus when it was held, which orders it against
   * the replies the same drop left unheard.
   */
  readonly requestId: string | null;
  readonly askedWith: string;
  readonly heldAt: number;
  readonly settled: ((fate: HeldSayFate) => void) | undefined;
  /** Preserves the shell origin if the offer has to wait for a permission to settle. */
  readonly reportUnconfirmed?: () => void;
}

/**
 * Why an unheard reply is offered again, which decides how it is framed: never spoken while the
 * call was up (`unheard`), cut into by the permission question before its end (`cut`), refused by
 * the provider and so never received by the model (`refused`), or left unspoken by the previous
 * call dropping (`dropped`).
 */
type ReofferReason = "unheard" | "cut" | "refused" | "dropped";

/** An unheard reply due to be offered again once the pending permission is settled. */
interface HeldReoffer {
  readonly reply: TrackedReply;
  readonly reason: ReofferReason;
}

/**
 * A trigger phrase the voice model spoke before any user speech since its anchor was transcribed.
 * It waits briefly for a transcript of speech that began before the phrase ended.
 */
interface UnheardTrigger {
  readonly trigger: Trigger;
  /**
   * The permission an approval or denial was spoken for; null for stop and hang-up. A permission's
   * codeword never changes, so the phrase still answers it exactly when it is still the one pending.
   */
  readonly permissionId: string | null;
  /** Absolute end of the model's audio when the phrase was recognised. */
  readonly phraseEndMs: number;
  /** The wake check waits the full grace so earlier fragments can revise the turn onset. */
  /** Wake verdicts wait out the grace so reordered fragments can supply an earlier onset. */
  readonly checkAtGraceEnd?: true;
  /** Speech that began before this (absolute ms) answers nothing the phrase could answer. */
  readonly floorMs: number;
  readonly cancel: () => void;
}

/**
 * Where user speech that can back a trigger phrase begins: fragments that arrived after `mark`
 * fragments of this call had been transcribed, and whose audio started at `floorMs` or later
 * (absolute ms).
 */
interface SpeechAnchor {
  readonly mark: number;
  readonly floorMs: number;
}

/** A fragment counts as the user speaking only if it holds a letter or a digit; its words are not read. */
const SPOKEN_CHARS = /[\p{L}\p{N}]/u;

/** Where a sentence of the voice model's lies on the call's timeline. */
interface SentenceSpan {
  readonly startMs: number;
  readonly endMs: number;
}

interface PendingPermission {
  readonly requestId: string;
  readonly codeword: string;
  /**
   * Whether the voice model has been sent the question (and its phrases). False while it waits for
   * a reply being spoken to finish ({@link DEFAULT_PERMISSION_QUESTION_WAIT_MS}): the model has then
   * asked nothing, so nothing about the question is withdrawn from it either.
   */
  readonly asked: boolean;
  /** How many fragments of this call's user speech had been transcribed when the question was put. */
  readonly speechMark: number;
  /**
   * Absolute time the question was put, less {@link UNHEARD_TRIGGER_GRACE_MS}: speech that began
   * earlier, whenever its transcript lands, was not an answer to it. The tolerance absorbs the
   * gap between the bridge's clock and the voice session's timeline.
   */
  readonly speechFloorMs: number;
  /** For the first exchange after wake, the output already in progress when the question was sent. */
  readonly outputBeforeQuestionMs: number | null;
  questionAudioStartMs: number | null;
  readonly toolName: string;
  readonly description: string;
  readonly delegationId: string | null;
  /** Cancels the hold's expiry and any wait for a reply to finish. */
  readonly cancelTimer: () => void;
}

/**
 * Spacing between progress notes. Every note stays in the model's context, so the spacing bounds
 * how much of it is step-by-step noise. GPT-Live cannot retract an append, so a newer step cannot
 * replace an older one: a step inside the window is dropped, and the next one outside it becomes
 * the latest reported step. This spacing does not bound freshness: if no later tool event arrives,
 * the last reported step can remain older than the window.
 */
const DEFAULT_TOOL_THROTTLE_MS = 5_000;
const DEFAULT_QUIET_FLUSH_MS = 700;
const DEFAULT_PERMISSION_HOLD_MS = 60_000;

/**
 * Longest a permission question waits for a reply the voice model is speaking to finish. The model
 * drops whatever it is saying to ask a permission question it is sent mid-speech, and never comes
 * back to the rest, so the bridge lets the reply end first. About as long as a
 * six-sentence reply takes to speak; it is taken from the agent's own hold, so a long reply leaves
 * less time to answer by voice, and the terminal dialog shows from the start either way.
 */
export const DEFAULT_PERMISSION_QUESTION_WAIT_MS = 20_000;

/**
 * Silence in the voice model's speech after which a reply it was speaking counts as over, for a
 * waiting permission question, while that reply has not yet been heard to its end: longer than a
 * pause between sentences. Once no reply is left to be heard, the shorter quiet flush is enough.
 */
export const DEFAULT_REPLY_PAUSE_MS = 1_500;
const STOP_EXCERPT_CHARS = 300;

/**
 * Longest error message set into a spoken note that a request could not be handed over: the
 * message is the transport's, read aloud to the user, so it is kept to a clause.
 */
const MAX_HANDOVER_ERROR_CHARS = 160;

/**
 * Longest reason set into a spoken note that the session refused a request: the session's own
 * words, read aloud, so kept to a clause.
 */
const MAX_REFUSAL_REASON_CHARS = 120;

/**
 * Longest error message set into a spoken note that stopping the agent failed: the message is the
 * transport's, read aloud right after the user asked for the stop, so it is kept short.
 */
const MAX_STOP_ERROR_CHARS = 120;

/**
 * Most codewords tried for one permission before one is taken whatever the announced texts hold:
 * more than those texts can hold between them (each is checked cut to the length it is set in at,
 * an action at 200 code points and a tool name at 64, and a user's name is at most 40), so with
 * the real picker, which never repeats a codeword it was told to avoid, the cap is never what ends
 * the search.
 */
const MAX_CODEWORD_PICKS = 64;

/**
 * How many of the agent's replies are held while a permission waits for the user's answer. The agent
 * itself waits on the permission, so a held reply is rare (a subagent, or a caller that is not
 * the agent); the bound keeps a flood from piling up behind the question. The `hold-full` result text
 * (`SAY_RESULT_TEXT` in `@agtvox/contracts`, copied by `vox say`) spells this number as a word, and a
 * test ties the two together.
 */
export const MAX_HELD_SAYS = 4;

/**
 * How long a trigger phrase spoken before any user speech was transcribed waits for a late
 * transcript. Transcription of the user's audio can land after the voice model has already
 * answered it; this covers that lag and no more, so a phrase nobody prompted is ignored quickly.
 */
export const UNHEARD_TRIGGER_GRACE_MS = 1_500;

/** An acknowledged append can still cross a pause when the acknowledgement was recent. */
const APPEND_PAUSE_RACE_MS = 2_000;

/**
 * How many of the agent's recent `say` texts are remembered, so the voice model re-speaking one is
 * kept out of the next spoken request's voice lines.
 */
const REMEMBERED_SAYS = 8;

/**
 * How many recent spoken requests' words are remembered, for framing a reply written before the
 * session saw them. More than ever wait behind one turn.
 */
const REMEMBERED_REQUESTS = 16;

/**
 * How long after a hand-over, and for how many fragments, the user's speech is timed against the
 * request (`request.speech-after-handover`): long enough to cover the wait's cap and a slow last
 * word, short enough that a user talking straight on adds only a few lines.
 */
const SPEECH_AFTER_HANDOVER_WINDOW_MS = 5_000;
const SPEECH_AFTER_HANDOVER_MAX = 8;

/**
 * Default settle: the quiet window and the cap on how long a request waits for the end of the
 * user turn its delegation fell inside (see {@link SpeechSettleTimings}).
 */
export const DEFAULT_SPEECH_SETTLE: SpeechSettleTimings = { quietMs: 400, capMs: 1_500 };

/**
 * How long words that carry on a request wait for a delegation to take them before the voice model
 * is told the agent lacks them: longer than the model usually takes to delegate what it just heard,
 * so a user who simply talks on brings no note.
 */
export const MISSING_WORDS_GRACE_MS = 2_000;

/** Most characters quoted to the agent of an earlier request's words, and of those that carry it on. */
const MAX_EARLIER_WORDS_CHARS = 300;

/** One conversation row offered to the session, and whether the session confirmed holding it. */
interface ContextRow {
  readonly sequence: number;
  readonly stored: Promise<boolean>;
  readonly userTurns: readonly string[];
  readonly utterances: readonly string[];
}

/** A request cut from the transcript, with the conversation rows that hold its words. */
interface PreparedRequest {
  readonly cut: RequestCut;
  readonly contextRows: readonly ContextRow[];
  /** The rows that hold the user's latest turn, the one the delegation can ask to act on. */
  readonly intendedRows: readonly ContextRow[];
  /** Whether those rows hold every word of the request. */
  readonly completeContext: boolean;
  /** Whether the session confirmed holding each row, in order; empty unless complete. */
  readonly stored: readonly boolean[];
}

/** What a settle wait saw: how long it waited, and the user fragments that arrived meanwhile. */
interface SettleOutcome {
  /** What the wait was for: the user's turn to end, or the request's first words to arrive. */
  readonly waitedFor: "turn-end" | "words";
  readonly waitedMs: number;
  readonly fragments: number;
  /** Milliseconds from the delegation to the last fragment that arrived in the wait; null for none. */
  readonly lastFragmentMs: number | null;
  /** Whether the cap ended the wait, rather than the quiet window. */
  readonly capped: boolean;
}

/**
 * What the voice model is told, silently, when words that carry on a request came after it was
 * handed over and no delegation has taken them. The model heard the user, so it can judge whether the
 * missing words matter; the bridge cannot, and hands nothing over that was not delegated.
 */
function missingWordsNote(user: string, agent: string): string {
  return `The rest of what ${user} said for this request came after it was handed over, so ${agent} does not have those words. If they change what was asked, hand it over again now; the missing words go with it, marked as part of this request.`;
}

/**
 * What the voice model is told about a request the bridge gives up on because it was re-bound to
 * a session before the session took the request up: whether it was in flight there or still
 * waiting to be handed over, it may not run.
 */
function reboundTell(user: string, terms: AgentPhrasebook["terminology"]): string {
  return `Agent Vox was re-attached to a ${terms.sessionName} session, so it no longer follows the request in progress; it may not have run. Tell ${user} and offer to send it again.`;
}

/**
 * What the voice model is told, silently, about a request the session already had when the bridge
 * was re-bound (`takenUp`: the agent had started on it; otherwise it was handed over and waits behind
 * the agent's current work): the agent goes on with it in that session's terminal, and the bridge no
 * longer follows it. Background only, since the re-bind was the user's own doing. Bound to the same
 * session again, a reply about it may still come, without the request's context; bound to another
 * session, its result appears only in the previous session's terminal, never on this call.
 */
function stoppedFollowingNote(user: string, takenUp: boolean, sameSession: boolean, terms: AgentPhrasebook["terminology"]): string {
  const has = takenUp
    ? `${terms.name} already had it and goes on with it in its session's ${terms.workspace}`
    : `${terms.name} already has it waiting in its session and picks it up there after its current work`;
  const reply = sameSession
    ? "any reply about it may come without the request's context"
    : `its result appears only in that session's ${terms.workspace}, not on this call`;
  return `Background only, nothing to say now. Agent Vox has stopped following this request. ${has}; ${reply}. Mention it only if ${user} asks about it.`;
}

/**
 * What the next call's voice model is told, silently, when the move to this session left the
 * previous session's last request not yet started there: `withdrawn`, it will not run there;
 * `handed-over`, the agent there picks it up after its current work. Either way nothing about it comes
 * through this call: a handed-over request's result appears only in that session's terminal, and
 * the model must not offer to report it. Background only (the band and page already show it once);
 * it lets the model answer if asked. The label is a session's name from outside the bridge, so it
 * goes in as a description only.
 */
function movedFromNote(label: string, status: MovedRequestStatus, user: string, terms: AgentPhrasebook["terminology"]): string {
  const session = reportedText(label, MAX_SESSION_LABEL_CHARS);
  const before = `Background only, nothing to say now. Before this call, ${user}'s last spoken request in another ${terms.sessionName} session, ${session},`;
  const fate =
    status === "withdrawn"
      ? `did not reach ${terms.name}: it was withdrawn when the call moved here, so it will not run there, and nothing about it will come through this call.`
      : `is still with ${terms.name} there: it was handed over before the call moved here, and ${terms.name} picks it up there after its current work. Its result appears only in ${session}'s ${terms.workspace}, not on this call.`;
  return `${before} ${fate} Mention it only if ${user} asks about it.`;
}

/**
 * The silent note that tells the voice model what the agent just did. It is background state for
 * answering "how is it going", not a line to say: it carries no status phrase to repeat, and it
 * says outright that nothing is to be spoken unless asked. The step is named in the agent's past
 * tense, which reads like an outcome, so the note also says it is a step and the work is unfinished.
 * The step carries text from outside the bridge, set in through reportedText like every such text.
 *
 * @see https://developers.openai.com/api/docs/guides/live-prompting (thinking appends do not request speech)
 */
function progressNote(summary: string, userName: string, terms: AgentPhrasebook["terminology"]): string {
  // The step names outside text (a command, a path, a tool), so it goes in as a report only.
  const step = reportedText(summary, MAX_ACTION_DESCRIPTION_CHARS);
  return `Background only, nothing to say now. Latest step ${terms.name} took on this request: ${terms.name} ${step}. That is a step, not the result, and the work is not finished. Mention it only if ${userName} asks how it is going, and then in your own words.`;
}

/**
 * The texts a permission's announcement and question put before the voice model, for choosing a
 * codeword none of them holds: the action, the tool name and the user's name, each as it is set in
 * (cut, flattened and named, `reportedText` and `voiceUser`) and as it arrived, cut to the same
 * length. As set in, because a cut can leave a codeword at its end that the whole text does not
 * hold ("amber anchorage" cut to "amber anchor…"); as it arrived as well, so that nothing the
 * flattening or naming changed hides one. Every text checked is bounded, so the search is too.
 */
function announcedTexts(toolName: string, description: string, userName: string | null): string[] {
  const prefix = (text: string, max: number): string => Array.from(text).slice(0, max).join("");
  return [
    prefix(description, MAX_ACTION_DESCRIPTION_CHARS),
    reportedText(description, MAX_ACTION_DESCRIPTION_CHARS),
    prefix(toolName, MAX_TOOL_NAME_CHARS),
    reportedText(toolName, MAX_TOOL_NAME_CHARS),
    userName ?? "",
    voiceUser(userName).name,
  ];
}

/** Whether `state` ends a request: it is then out of flight for good. */
function isEnded(state: RequestTransition["state"]): state is EndedState {
  return state === "answered" || state === "undelivered" || state === "unfinished" || state === "stopped-following";
}

/**
 * The ledger transitions recorded as their own event; `undelivered` and `stopped-following` are
 * recorded with their reason instead.
 */
const TRANSITION_EVENTS = {
  queued: "request.queued",
  delivered: "request.delivered",
  "taken-up": "request.taken-up",
  answered: "request.answered",
} as const;

/**
 * Upper bound on how long the bridge waits for the hang-up phrase's audio to finish, measured
 * from the transcript's own timing. GPT-Live has no output-done or transcript-done event, but
 * each output transcript fragment carries the session-timeline end of the audio it transcribes;
 * mapped onto the wall clock (approximately: the session epoch is taken when the SDP exchange
 * completes) that says how much of the phrase is still to play. The bound keeps an epoch error
 * from ever stretching the hang-up past a short, sub-second wait.
 */
export const HANG_UP_MAX_SPEECH_WAIT_MS = 600;

/**
 * Fixed allowance added after the phrase's audio ends, for the WebRTC jitter buffer and the
 * network path to the listener's speaker, so closing the session does not clip the phrase.
 */
export const HANG_UP_PLAYOUT_TAIL_MS = 300;

function defaultSetTimer(fn: () => void, ms: number): () => void {
  const handle = setTimeout(fn, ms);
  return () => {
    clearTimeout(handle);
  };
}

/** Why a spoken append was sent, for diagnosing commentary delayed by standby. */
type VoiceAppendPurpose = EmitInput<"voice.append-while-paused">["data"]["purpose"];

export class DelegationRouter {
  readonly #deps: DelegationRouterDeps;
  readonly #assembler = new TranscriptAssembler();
  /** Whether the router has closed and must refuse further work. */
  #closed = false;
  /** Cancels every timer still armed through the router. */
  readonly #timers = new Set<() => void>();
  /** Ends each pending speech-settle wait when the router closes. */
  readonly #settleClosures = new Set<() => void>();
  /** Cuts in delegation order: a delegation waits for the one before it to be cut first. */
  readonly #cutChain = new SerialQueue();
  /** Settle waits listening for the user's next transcript fragment. */
  readonly #speechListeners = new Set<() => void>();
  /** Delegations whose requests are not cut yet. */
  #cutsPending = 0;
  /** Cancels the wait of {@link #awaitMissingWords}; null while none runs. */
  #cancelMissingWords: (() => void) | null = null;
  /** The request the voice model was last told lacks some of its words. */
  #missingWordsTold: string | null = null;
  /** Moves on whenever a call starts or ends, so work begun in a call can tell it is over. */
  #callGeneration = 0;
  /**
   * The most recent cut: its request, when its delegation arrived (router clock), and whether a
   * late fragment of it has been recorded yet (once per request).
   */
  #lastCut: { readonly id: string; readonly delegatedAt: number; lateReported: boolean } | null = null;
  /**
   * How many times the bridge has been bound to a session: asynchronous work that waited across
   * a change of binding belongs to the previous one and must not affect the one now current.
   */
  #bindings = 0;
  /** Ending a conversation also invalidates work that has not yet been handed over. */
  #conversation = 0;
  /** Each context sequence and its receipt belongs to the current binding alone. */
  #contextSequence = 0;
  readonly #contextFragments = new Map<number, ContextRow>();
  /** Identities are unique for this bridge run, even across binding changes. */
  #nextUtterance = 0;
  /** Utterance IDs for entry timing, needed only until the request is taken up or ends. */
  readonly #requestUtterances = new Map<string, readonly string[]>();
  /** Rows are offered in order; an unresponsive earlier row cannot make a later one overtake it. */
  #contextSendChain: Promise<void> = Promise.resolve();
  #cancelContextQuiet: (() => void) | null = null;
  /**
   * The request that ended most recently in the current binding, and how: what the bridge state's
   * `agent.lastEnded` shows. Null once the bridge is bound to another session, so the newly bound
   * session never reports a request of the previous one, not even in a state published mid-bind.
   */
  #lastEndedInBinding: { readonly id: string; readonly delivery: EndedDelivery } | null = null;
  /**
   * True while a bind to another session ends the previous binding's requests: how they end is
   * that binding's, so none of them becomes the new session's last request.
   */
  #closingBinding = false;
  /**
   * The session the call last moved from, when the move left its last request not yet started
   * there (withdrawn, or handed over and waiting): what the bridge state's `agent.movedFrom` shows,
   * and what the next call's voice model is told. `told` once a call here was ready and its voice
   * model had the fact, which is when the band and page show it too; that call's end clears it, as
   * does a request made in this binding or another bind. A call that ends before it is ready
   * leaves it for the next.
   */
  #movedFrom: { readonly label: string; readonly request: string; readonly status: MovedRequestStatus; told: boolean } | null = null;
  /**
   * Unheard replies due to be offered again, held while a permission waits for the user's answer
   * like any reply; offered once it is settled.
   */
  #heldReoffers: HeldReoffer[] = [];
  /**
   * The latest reply a dropped call ended on before the voice model had said it, offered once
   * more when the next call on this session is ready ({@link onVoiceReady}). Only a reply the
   * model was offered once so far is kept, so that offer is its last. Memory only: it goes with
   * the bridge.
   */
  #leftByDrop: TrackedReply | null = null;
  /**
   * While a call that dropped is being ended, the replies it ended on unheard, in the order they
   * were judged; null at any other time, including while a requested close is being ended.
   */
  #endedByDrop: TrackedReply[] | null = null;
  /**
   * The held replies a dropped call is ending on, by the reply each stands for in
   * {@link #endedByDrop}: their fate waits for the decision of which reply is kept. Empty at any
   * other time.
   */
  readonly #heldEndedByDrop = new Map<TrackedReply, HeldSay>();
  /** The latest hand-over, while the speech after it is still being timed. */
  #afterHandover: { readonly id: string; readonly at: number; readonly offsetMs: number; reported: number } | null = null;
  /** Every reply from `say`, followed until the voice model visibly speaks it. */
  readonly #replies: ReplyTracker;
  /**
   * The user's words of each recent spoken request, by id, for stale reply framing and to
   * distinguish a restatement from a spoken reply. In-flight requests are retained even when
   * they exceed {@link REMEMBERED_REQUESTS}; older finished requests are pruned first.
   */
  readonly #requestWords = new Map<string, string>();
  readonly #splitter = new SentenceSplitter();
  /** Every spoken request handed over, by id, and how each ended. */
  readonly #ledger: RequestLedger;
  /** Start of a fresh delivery attempt after a proven-safe reoffer; initial attempts use the ledger. */
  readonly #deliveryAttemptAt = new Map<string, number>();
  /** Passive lexical diagnostics, with windows supplied by actual request and say attribution. */
  readonly #earlyOutcomeWords: EarlyOutcomeWords;
  /** The number of the newest turn opened; turns are numbered from 1 per router. */
  #turnCount = 0;
  /** The turn running in the session, as its start and end signals report it; null between turns. */
  #openTurn: number | null = null;
  /** Eligibility is separate from delivery: clearing context must not stop outstanding work. */
  readonly #recapRequests = new Set<string>();
  /** Whether new work belongs to a retained conversation, false between clearing and a new call. */
  #recapActive = true;
  /** An old turn cannot repopulate context after a conversation or binding boundary. */
  #recapTurn = false;
  /** Recent accepted say inputs in eligible context, independent of delegation's echo filtering. */
  readonly #recapSays: string[] = [];
  /**
   * The last request that reached the bound session and its most recently observed tool step.
   * Without `briefTerminalWork` the request is always a spoken one and no step is kept.
   */
  #workTask: string | null = null;
  #workStep: { readonly text: string; readonly atMs: number } | null = null;
  /** Idle requires positive evidence. A new binding begins with unknown activity. */
  #workIdleObserved = false;
  /** A terminal or spoken question with no newer observed user prompt. */
  #workQuestion: string | null = null;
  /** An observed permission prompt handled by the terminal. Further session activity supersedes it. */
  #terminalPermission = false;
  /** Latest gap's numeric facts only; rejected say text is never retained here. */
  #gap: { -readonly [K in keyof GapFacts]: GapFacts[K] } | null = null;
  /** Each voice session is briefed once; only a failed nonempty handoff leaves facts unconsumed. */
  #recapSent = false;
  /** Whether the current call has reported standby without a subsequent wake. */
  #voicePaused = false;
  /** A standby-capable call keeps queued replies through same-session rebinding. */
  #standbyEnabled = false;
  /** A cued reply keeps its original ID through wake and reoffer. Other commentary has no reply transcript tracker. */
  readonly #standbyNotes = new Map<string, "reply" | "commentary">();
  /** A late refusal of a superseded reply cannot become the next call's recovery. */
  #latestReplyAppendId: string | null = null;
  /** A legacy page's loss waits for a ready voice transport and is announced once per loss. */
  #legacyMicrophone: "working" | "lost" | "announced" = "working";
  /** The latest refused first offer can still be recovered if this call drops. */
  #rejectedStandbyReply: TrackedReply | null = null;
  /** The first exchange after wake, bounded by the model's output on the session audio clock. */
  #wakeExchange: { readonly previousOutputEndMs: number; firstOutputStartMs: number | null } | null = null;
  #voiceResumed = false;
  readonly #commentaryAtPause = new Map<string, {
    acceptedAt?: number;
    readonly purpose: VoiceAppendPurpose;
    readonly ids: CorrelationIds;
  }>();
  /** Whether the agent spoke (`say`) for one of the open turn's requests. */
  #saidInTurn = false;
  /**
   * In-flight requests spoken in a call that has since ended. Appends about them are not sent:
   * the voice session that delegated them is gone. Cleared as each one ends.
   */
  readonly #outlivedCall = new Set<string>();
  /**
   * In-flight requests the voice model was told are queued and that have not been taken up yet:
   * each one is owed the started note when it is. Cleared as each one starts or ends.
   */
  readonly #toldQueued = new Set<string>();
  /**
   * The newest `say` texts handed to the voice model, oldest first (at most
   * {@link REMEMBERED_SAYS}): what the voice may re-speak, which a spoken request leaves out.
   */
  readonly #spokenSays: string[] = [];
  #pending: PendingPermission | null = null;
  /** Codewords given out in this call, so none is offered twice in one conversation. */
  readonly #usedCodewords = new Set<string>();
  /**
   * Codewords the voice model has been shown in this call, in its instructions or in any append
   * the router sent, so a permission's codeword is never one the model may read back from text it
   * already holds: outside text (a refusal reason, an error, a step the agent took, a label, the agent's
   * own reply) can hold one by chance or by listing many. Taken from the text as it was sent, at the
   * one exit every append leaves by, so no builder has to report it. Starts empty with each call;
   * at most the whole codeword list.
   */
  readonly #seenCodewords = new Set<string>();
  /**
   * Absolute start of each fragment of the user's speech transcribed in this binding and call, in
   * arrival order (only fragments holding a letter or digit). Speech from an earlier binding or
   * call answers nothing now, so the list starts empty at either boundary.
   */
  #callSpeech: number[] = [];
  /** Trigger phrases waiting for a late transcript of the user's speech, oldest first. */
  #unheard: UnheardTrigger[] = [];
  /** Replies held while the pending permission waits, oldest first. */
  #heldSays: HeldSay[] = [];
  #lastToolThinkingAt = Number.NEGATIVE_INFINITY;
  #cancelQuietTimer: (() => void) | null = null;
  #lastPermissionHandledAt = Number.NEGATIVE_INFINITY;
  /** Greatest absolute output-fragment end seen: the high-water mark for audio playback. */
  #lastOutputEndMs = Number.NEGATIVE_INFINITY;
  /**
   * Absolute end carried by the most recently received output fragment containing text. Sentence timing
   * follows this arrival-order value so consent stays tied to the fragment that completed it even
   * when transcript fragments arrive out of timeline order.
   */
  #lastOutputFragmentEndMs = Number.NEGATIVE_INFINITY;
  /** Where the sentence the splitter is holding began on the call's timeline; null when it holds none. */
  #sentenceStartMs: number | null = null;
  /** When (the router's clock) the newest output fragment holding words arrived. */
  #lastOutputAt = Number.NEGATIVE_INFINITY;
  /**
   * Until when (the router's clock) the model's audio so far plays: each fragment is taken to play
   * from its arrival for as long as it lasts, since its audio runs past the arrival of its words.
   */
  #audioUntil = Number.NEGATIVE_INFINITY;
  /** Until when (the router's clock) the latest reply heard is still playing. */
  #voicedReplyAudioUntil = Number.NEGATIVE_INFINITY;
  /**
   * The pending permission's question, waiting for the reply being spoken to finish: when the wait
   * began, and the timers that end it (the cap, and the pause in the model's speech).
   */
  #questionWait: { readonly since: number; readonly cancelCap: () => void; cancelPause: () => void } | null = null;
  /** Cancels the scheduled hang-up; non-null from the hang-up phrase until the call ends. */
  #cancelHangUp: (() => void) | null = null;
  /**
   * Whether the bound session is in a turn, as its hooks report: from a submitted prompt or a
   * finished tool until its Stop. False until the session shows activity.
   */
  #sessionBusy = false;
  /** When the bound session last reported anything (a hook, its plugin, a `say`). */
  #lastSessionActivityAt = Number.NEGATIVE_INFINITY;
  /**
   * Whether the bound session was reachable when its adapter last described it. A bind starts
   * reachable (binding has just found the session), so only a change to unreachable ends what was
   * in flight there.
   */
  #sessionReachable = true;
  /**
   * User name the latest call carries (null: none). Kept after the call ends, since the agent's
   * work for that call may still finish and be reported in its words.
   */
  #userName: string | null = null;

  constructor(deps: DelegationRouterDeps) {
    this.#deps = deps;
    this.#replies = new ReplyTracker({
      now: () => this.#now(),
      setTimer: (fn, ms) => this.#setTimer(fn, ms),
      onVerdict: (verdict, appendId, transcriptMatched) => {
        if (appendId !== null) this.#commentaryAtPause.delete(appendId);
        this.#onReplyVerdict(verdict, transcriptMatched);
      },
      windowMs: deps.replyHeardWindowMs ?? DEFAULT_REPLY_HEARD_WINDOW_MS,
    });
    this.#earlyOutcomeWords = new EarlyOutcomeWords((event) => { this.#deps.emit?.(event); });
    this.#ledger = new RequestLedger({
      now: () => this.#now(),
      onTransition: (record, transition) => {
        this.#onTransition(record, transition);
      },
    });
  }

  /** Stops all router work. Pending speech waits resolve without cutting or handing over a request. */
  close(): void {
    if (this.#isClosed()) return;
    this.#closed = true;
    for (const cancel of this.#timers) cancel();
    for (const finish of this.#settleClosures) finish();
  }

  /**
   * The spoken requests in flight, oldest first, each with how far its delivery has got: what
   * the bridge state's `agent.requests` shows.
   */
  requestsInFlight(): readonly { id: string; delivery: DeliveryState }[] {
    // A request in flight is never in an ending state; the guard only narrows the type.
    return this.#ledger
      .inFlight()
      .flatMap((r) => (r.state === "stopped-following" || r.state === "unfinished" ? [] : [{ id: r.id, delivery: r.state }]));
  }

  /**
   * The spoken request that ended most recently in the current binding and how it ended, or null
   * when none has since the bridge was last bound.
   */
  lastEndedRequest(): { id: string; delivery: EndedDelivery } | null {
    return this.#lastEndedInBinding;
  }

  /**
   * The session the call moved from, its last request and what the move did with it, when the agent
   * had not started that request there; null otherwise.
   */
  movedFrom(): MovedFrom | null {
    const moved = this.#movedFrom;
    return moved === null ? null : { label: moved.label, request: moved.request, status: moved.status };
  }

  /**
   * The request the agent's words, tools and permission requests belong to right now: the current
   * turn's most recently taken-up open request, or null. A request still waiting behind the turn
   * never is.
   */
  requestInScope(): string | null {
    return this.#attributionTarget()?.id ?? null;
  }

  /**
   * The name the latest call gives its user (null: none). Kept after the call ends, since the agent's
   * work for that call may still finish; the adapter addresses spoken requests with it.
   */
  callUserName(): string | null {
    return this.#userName;
  }

  /**
   * The permission request held for a spoken answer, as the bridge's state shows it; null when
   * none is held.
   */
  pendingPermission(): HeldPermission | null {
    const pending = this.#pending;
    return pending === null
      ? null
      : { requestId: pending.requestId, toolName: pending.toolName, description: pending.description };
  }

  // ---------------------------------------------------------------- voice → router

  /**
   * A fragment of the user's speech was transcribed. Besides feeding the request assembler, one
   * holding a letter or digit is the evidence that the user spoke, which a trigger phrase needs;
   * its words are never read for that, and punctuation or invisible characters alone are not speech.
   */
  onInputTranscript(delta: InputTranscriptDeltaEvent): void {
    if (this.#isClosed()) return;
    const arrival = this.#assembler.feedInput(delta);
    if (arrival === "before-binding") return;
    this.#scheduleContext();
    this.#timeSpeechAfterHandover(delta);
    for (const listener of [...this.#speechListeners]) listener();
    if (arrival === "late" && this.#lastCut !== null && !this.#lastCut.lateReported) {
      this.#lastCut.lateReported = true;
      const sinceDelegationMs = this.#now() - this.#lastCut.delegatedAt;
      // Counts only: the words reach the next request, and the log quotes them there.
      this.#emit({
        level: "debug",
        kind: "request.late-speech",
        msg: `user speech arrived ${String(sinceDelegationMs)} ms after the request was cut; the next request carries it`,
        ids: { request: this.#lastCut.id },
        data: { sinceDelegationMs, chars: delta.delta.length },
      });
    }
    // Counted from the latest fragment, so nothing is said while the user is still talking.
    this.#dropMissingWords();
    if (this.#assembler.pendingContinuation() !== null) this.#awaitMissingWords();
    this.#deps.ui({ kind: "caption", role: "user", text: delta.delta, final: false });
    if (!SPOKEN_CHARS.test(delta.delta)) return;
    const startMs = this.#assembler.absoluteMs(delta.start_ms);
    this.#replies.userSpoke(delta.delta, startMs);
    this.#callSpeech.push(startMs);
    const wake = this.#wakeExchange;
    if (wake?.firstOutputStartMs != null && startMs > wake.firstOutputStartMs) {
      const boundary = wake.firstOutputStartMs;
      const turns = this.#assembler.turns();
      // A distinct user turn after the model's response ends the first exchange. A continuation
      // that extends across its onset still belongs to the wake turn.
      if (turns.some((turn) => turn.startMs >= wake.previousOutputEndMs && turn.startMs < boundary && turn.endMs > turn.startMs)
        && turns.some((turn) => turn.startMs > this.#lastOutputEndMs && turn.endMs > turn.startMs
          && turn.startMs <= startMs && turn.endMs >= startMs)) {
        this.#wakeExchange = null;
      }
    }
    this.#settleUnheard(startMs);
  }

  onOutputTranscript(delta: OutputTranscriptDeltaEvent): void {
    if (this.#isClosed()) return;
    if (!this.#assembler.feedOutput(delta)) return;
    if (SPOKEN_CHARS.test(delta.delta)) {
      this.#lastOutputAt = this.#now();
      this.#replies.voiceSpeaking({ text: delta.delta, startMs: this.#assembler.absoluteMs(delta.start_ms), endMs: this.#assembler.absoluteMs(delta.end_ms) });
      // Its audio plays from its arrival for as long as it lasts, on the router's own clock.
      this.#audioUntil = Math.max(this.#audioUntil, this.#lastOutputAt + Math.max(0, delta.end_ms - delta.start_ms));
    }
    this.#earlyOutcomeWords.output(delta.delta);
    this.#scheduleContext();
    this.#deps.ui({ kind: "caption", role: "assistant", text: delta.delta, final: false });
    // A sentence whose terminator was already buffered was complete when the previous fragment
    // ended; it is emitted only now because this fragment brought the whitespace after it. Its
    // phrase ended there, not at the end of this fragment's later words.
    const heldEndMs = this.#splitter.peekTerminated() === null ? null : this.#lastOutputFragmentEndMs;
    const fragmentStartMs = this.#assembler.absoluteMs(delta.start_ms);
    const wake = this.#wakeExchange;
    if (wake !== null && Number.isFinite(fragmentStartMs) && Number.isFinite(delta.end_ms)
      && delta.end_ms > delta.start_ms && SPOKEN_CHARS.test(delta.delta)
      && fragmentStartMs > wake.previousOutputEndMs) {
      wake.firstOutputStartMs = Math.min(wake.firstOutputStartMs ?? fragmentStartMs, fragmentStartMs);
    }
    const fragmentEndMs = this.#assembler.absoluteMs(delta.end_ms);
    // The first sentence this fragment completes began where the held words did (or here);
    // any later one began within this fragment.
    const firstStartMs = this.#sentenceStartMs ?? fragmentStartMs;
    this.#lastOutputEndMs = Math.max(this.#lastOutputEndMs, fragmentEndMs);
    if (delta.delta.trim() !== "") this.#lastOutputFragmentEndMs = fragmentEndMs;
    // Stamped with when it arrived: only words that arrive after a reply is offered can say it.
    const sentences = this.#splitter.pushStamped(delta.delta, this.#now());
    sentences.forEach((sentence, i) => {
      this.#handleAssistantSentence(sentence, { startMs: i === 0 ? firstStartMs : fragmentStartMs, endMs: i === 0 && heldEndMs !== null ? heldEndMs : fragmentEndMs });
    });
    this.#sentenceStartMs = this.#splitter.buffering() ? (sentences.length === 0 ? firstStartMs : fragmentStartMs) : null;
    // The hang-up phrase is the model's last words, so no whitespace follows it to complete the
    // sentence; waiting for the quiet flush would add that whole silence to the hang-up. A
    // terminated "Hanging up." cannot plausibly be the start of a longer token, so act on it now.
    const terminated = this.#splitter.peekTerminated();
    if (terminated !== null && !this.#splitter.inQuotation() && detectTrigger(terminated, null)?.kind === "hangUp") {
      const hangUp = this.#splitter.flushStamped();
      if (hangUp !== null) this.#handleAssistantSentence(hangUp, this.#heldSentenceSpan());
    }
    this.#cancelQuietTimer?.();
    this.#cancelQuietTimer = this.#setTimer(() => {
      this.#earlyOutcomeWords.quiet();
      const tail = this.#splitter.flushStamped();
      if (tail !== null) this.#handleAssistantSentence(tail, this.#heldSentenceSpan());
      this.#replies.voiceQuiet();
    }, this.#deps.quietFlushMs ?? DEFAULT_QUIET_FLUSH_MS);
    if (this.#questionWait !== null) this.#armQuestionPause();
  }

  /**
   * A new client delegation: queue the spoken request and hand it to the agent at once, whatever
   * else is in flight. Its confirmation window opens before the hand-over is awaited, since the
   * session may take the request up while the hand-over is still settling (the inbox post waits
   * out a reply window). The request carries the conversation since the previous one (the user's
   * words and, as context, the voice model's follow-ups; see `core/exchange.ts`). A delegation
   * that falls inside the user's turn first waits for that turn's last fragments
   * ({@link SpeechSettleTimings}), so the request ends where the user stopped.
   */
  async onDelegation(event: DelegationCreatedEvent, beginCapture?: () => { consume: () => symbol | undefined }): Promise<void> {
    if (this.#isClosed()) return;
    if (event.delegation.target !== "client") return;
    const id = event.delegation.id;
    const delegatedAt = this.#now();
    const mark = this.#assembler.markAt(event.offset_ms);
    const offsetAbsMs = mark.atMs;
    const callGeneration = this.#callGeneration;
    const latestEnd = this.#assembler.latestInputEndMs();
    this.#emit({
      level: "debug",
      kind: "request.delegation-timing",
      msg: `delegated at ${String(event.offset_ms)} ms; ${latestEnd === null ? "no user speech received yet" : `latest user fragment ends ${String(latestEnd - offsetAbsMs)} ms from the offset`}`,
      ids: { request: id },
      data: { offsetMs: event.offset_ms, latestEndMinusOffsetMs: latestEnd === null ? null : latestEnd - offsetAbsMs },
    });
    const binding = this.#bindings;
    const conversation = this.#conversation;
    const capture = beginCapture?.();
    this.#cutsPending += 1;
    const cutting = this.#cutChain.run(async () => {
      let cut: RequestCut | null;
      try {
        cut = await this.#cutRequest(id, mark, delegatedAt, binding);
      } finally {
        this.#cutsPending -= 1;
      }
      if (cut === null) return null;
      this.#flushContext();
      const contextRows = cut.fragmentIds.flatMap((fragment) => {
        const row = this.#contextFragments.get(fragment);
        return row === undefined ? [] : [row];
      });
      const completeContext = contextRows.length > 0 && contextRows.length === cut.fragmentIds.length &&
        cut.turns.filter((turn) => turn.speaker === "user").every((turn) =>
          contextRows.some((row) => row.userTurns.some((text) => text.includes(turn.text))));
      const stored = completeContext ? await Promise.all(contextRows.map((row) => row.stored)) : [];
      if (binding !== this.#bindings) return null;
      const intendedRows = cut.intendedFragmentIds.flatMap((fragment) => {
        const row = this.#contextFragments.get(fragment);
        return row === undefined ? [] : [row];
      });
      return { cut, contextRows, intendedRows, completeContext, stored };
    });
    const prepared = await cutting;
    const call = capture?.consume();
    if (capture !== undefined && call === undefined) return;
    if (this.#isClosed()) return;
    // The call's end marked only requests already in the ledger; this one was not there yet.
    if (callGeneration !== this.#callGeneration) this.#outlivedCall.add(id);
    try {
      await this.#handOver({ id, prepared, mark, delegatedAt, call, captured: capture !== undefined, conversation });
    } finally {
      if (this.#inFlight(id) === null) this.#outlivedCall.delete(id);
    }
  }

  /**
   * Hands a cut request to the agent, or tells the voice model why there is nothing to hand over.
   * `prepared` is null when the bridge was re-bound before the cut.
   */
  async #handOver({ id, prepared, mark, delegatedAt, call, captured, conversation }: {
    readonly id: string;
    readonly prepared: PreparedRequest | null;
    readonly mark: DelegationMark;
    readonly delegatedAt: number;
    readonly call: symbol | undefined;
    readonly captured: boolean;
    readonly conversation: number;
  }): Promise<void> {
    if (prepared === null) {
      if (conversation !== this.#conversation) return;
      // Asked of the previous binding: handing it to the session bound since would run it there.
      this.#emit({
        level: "debug",
        kind: "request.rebound-before-handover",
        msg: "the bridge was re-bound while the request waited for the user's turn to end; it was not handed over",
        ids: { request: id },
        data: {},
      });
      if (!captured) this.#voiceAbout(id, "commentary", reboundTell(this.#user().name, this.#phrases.terminology));
      return;
    }
    const { cut, contextRows, intendedRows, completeContext, stored } = prepared;
    const repeated = cut.repeats.filter((r) => this.#inFlight(r) !== null);
    if (cut.repeats.length > 0) {
      // The original requests still own these words, even if their agent has yet to receive them.
      const first = this.#ledger.inFlight()[0];
      const behind = first !== undefined && !repeated.includes(first.id);
      this.#emit({
        level: "debug",
        kind: "request.repeated",
        msg: "a re-delegation of words already handed over; nothing new was handed over",
        ids: { request: id },
        data: { repeatsInFlight: repeated.length },
      });
      if (repeated.length === 0) {
        this.#voiceAbout(id, "thinking", "These words already belonged to an earlier request. Nothing new was handed over. Do not promise another turn.");
        return;
      }
      this.#voiceAbout(id, "thinking", this.#phrases.repeated(
        repeated.map((requestId) => this.#handoverFacts(requestId, behind, false)), behind,
      ));
      return;
    }
    const exchange = composeExchange(cut.turns, this.#spokenSays);
    const text = exchange
      .filter((line) => line.speaker === "user")
      .map((line) => line.text)
      .join(" ");
    const voiceLines = exchange.filter((line) => line.speaker === "voice");
    if (text.trim() !== "") {
      this.#requestWords.set(id, text);
      for (const old of this.#requestWords.keys()) {
        if (this.#requestWords.size <= REMEMBERED_REQUESTS) break;
        // A waiting or running request can still receive a reply, so its words remain necessary
        // to distinguish that reply from the question it answers.
        if (old !== id && this.#inFlight(old) === null) this.#requestWords.delete(old);
      }
    }
    if (text.trim() === "") {
      // Nothing is handed over, so nothing is queued: the requests in flight are unaffected.
      this.#emit({
        level: "warn",
        kind: "request.no-text",
        msg: "no spoken request text was captured; asking the voice to have it repeated",
        ids: { request: id },
        data: {},
      });
      this.#voiceAbout(id, "thinking", `No spoken request text was captured; ask ${this.#user().name} to repeat what they want ${this.#phrases.name} to do.`);
      return;
    }
    // GPT-Live delegates each id once; a repeat is not tracked twice.
    if (this.#known(id)) return;
    const utterances = [...new Set(contextRows.flatMap((row) => row.utterances))];
    this.#requestUtterances.set(id, utterances);
    for (const utterance of utterances) this.#emit({ level: "debug", kind: "utterance.delegated", msg: "utterance delegated", ids: { request: id }, data: { utterance, atMs: delegatedAt } });
    const sequences = completeContext && stored.every(Boolean) && intendedRows.length === cut.intendedFragmentIds.length
      ? intendedRows.map((row) => row.sequence) : [];
    const context = sequences.length === 0 ? undefined : { first: Math.min(...sequences), last: Math.max(...sequences), required: [...new Set(contextRows.map((row) => row.sequence))] };
    if (context === undefined) for (const utterance of utterances) this.#emit({ level: "debug", kind: "utterance.fallback", msg: "request carries conversation", ids: { request: id }, data: { utterance, atMs: this.#now() } });
    // Work ahead of it is a spoken request still in flight, or a turn the session is running for
    // anything else (a prompt typed in the terminal): either way the request waits for it.
    const behindWork = this.#sessionBusy ? "running" : this.#ledger.inFlight().length > 0 || !this.#delivery.canReceiveNow() ? "queued" : null;
    const behind = behindWork !== null;
    for (const utterance of utterances) this.#emit({ level: "debug", kind: "utterance.queued", msg: "utterance request queued", ids: { request: id }, data: { utterance, atMs: this.#now(), behindWork } });
    if (this.#recapActive) this.#recapRequests.add(id);
    this.#ledger.queue(id);
    this.#armWindow(id);
    const earlierWords = cut.continues === null ? undefined : this.#requestWords.get(cut.continues.requestId);
    const continues = cut.continues === null ? undefined : {
      requestId: cut.continues.requestId,
      ...optional({ earlierWords: earlierWords === undefined ? undefined : truncate(earlierWords, MAX_EARLIER_WORDS_CHARS) }),
      words: truncate(cut.continues.text, MAX_EARLIER_WORDS_CHARS),
    };
    const startedAt = this.#now();
    const agent = this.#deps.agent();
    try {
      if (agent === null) throw new Error(`no ${this.#deps.unboundPhrases.sessionName} session is bound`);
      await agent.post({ id, exchange, ...optional({ context, continues }) }, call);
      if (this.#isClosed()) return;
      const handoverMs = this.#now() - startedAt;
      // Quotes the user's words only, and only while the transcript is logged; the voice lines
      // are counted, never quoted (they are already in the log as `voice.said`).
      this.#emit({
        level: "info",
        kind: "request.handed-over",
        msg: `handed over in ${String(handoverMs)} ms (${String(text.length)} chars)${this.#quote(text, 80)}; waiting for the session to confirm it`,
        ids: { request: id },
        data: {
          chars: text.length,
          voiceLines: voiceLines.length,
          voiceChars: voiceLines.reduce((sum, line) => sum + line.text.length, 0),
        },
        durMs: handoverMs,
      });
      // Speech of a later call says nothing about how long this request should have waited.
      if (!this.#outlivedCall.has(id)) this.#afterHandover = { id, at: this.#now(), offsetMs: mark.atMs, reported: 0 };
      // False when the session already took it up during the hand-over, or it has ended.
      this.#ledger.delivered(id);
      const record = this.#inFlight(id);
      if (record === null) return;
      // Read again after the hand-over, which takes time: a turn the session started meanwhile is
      // ahead of it too, and one taken up meanwhile (the turn ahead ended) is not waiting.
      const note = agent.phrases.handover(this.#handoverFacts(id, behind || this.#sessionBusy, !behind));
      if (this.#voiceAbout(id, "thinking", note.text) && note.queued) this.#toldQueued.add(id);
    } catch (err) {
      if (this.#isClosed()) return;
      const message = errorMessage(err);
      this.#emit({
        level: "error",
        kind: "request.post-failed",
        msg: `post failed: ${message}`,
        ids: { request: id },
        data: { error: message },
      });
      // A session that already reported it taken up has it, whatever the hand-over said.
      if (this.#inFlight(id)?.state === "taken-up") return;
      this.#undeliver(id, {
        reason: "post-failed",
        why: "no path to the session accepted it",
        withdraw: false,
        tell: `The request could not reach ${(agent?.phrases ?? this.#deps.unboundPhrases).sessionName}: ${reportedText(message, MAX_HANDOVER_ERROR_CHARS)}. Tell ${this.#user().name}.`,
      });
    }
  }

  get #phrases(): AgentPhrasebook {
    return this.#deps.agent()?.phrases ?? this.#deps.unboundPhrases;
  }

  get #delivery(): DeliveryPolicy {
    return this.#deps.agent()?.deliveryPolicy ?? this.#deps.unboundDelivery;
  }

  #handoverFacts(id: string, behind: boolean, readyAtPost: boolean): HandoverFacts {
    return {
      id, behind, readyAtPost,
      first: this.#ledger.inFlight()[0]?.id === id,
      received: this.#inFlight(id)?.state === "taken-up",
    };
  }

  /** A quiet interval makes the accumulated fragments available without waiting for a request. */
  #scheduleContext(): void {
    if ((this.#deps.agent()?.context ?? null) === null) return;
    this.#cancelContextQuiet?.();
    this.#cancelContextQuiet = this.#setTimer(() => {
      this.#cancelContextQuiet = null;
      this.#flushContext();
    }, 900);
  }

  /** Offers each new fragment once; a failed or uncertain receipt forces a full request. */
  #flushContext(): void {
    const agent = this.#deps.agent();
    const postContext = agent?.context ?? null;
    if (postContext === null) return;
    this.#cancelContextQuiet?.();
    this.#cancelContextQuiet = null;
    const batch = this.#assembler.takeSettled();
    if (batch.turns.length === 0) return;
    const binding = this.#bindings;
    for (const [index, turn] of batch.turns.entries()) {
      const sequence = ++this.#contextSequence;
      const utterance = `u-${String(++this.#nextUtterance)}`;
      this.#emit({ level: "debug", kind: "utterance.speech-ended", msg: "utterance speech ended", ids: {}, data: { utterance, speaker: turn.speaker, startMs: turn.startMs, endMs: turn.endMs } });
      this.#emit({ level: "debug", kind: "utterance.settled", msg: "utterance settled", ids: {}, data: { utterance, atMs: this.#now() } });
      // A receipt may arrive after shutdown; neither later rows nor their timing belong to a closed router.
      const stored = this.#contextSendChain.then(() => !this.#isClosed() && binding === this.#bindings
        ? postContext(sequence, [{ speaker: turn.speaker, text: turn.text }]) : false).then((ok) => {
        if (ok && !this.#isClosed() && binding === this.#bindings) this.#emit({ level: "debug", kind: "utterance.stored", msg: "utterance context stored", ids: {}, data: { utterance, atMs: this.#now() } });
        return ok;
      }).catch(() => false);
      this.#contextSendChain = stored.then(() => undefined);
      const userTurns = turn.speaker === "user" ? [turn.text] : [];
      for (const id of batch.turnFragments[index] ?? []) this.#contextFragments.set(id, { sequence, stored, userTurns, utterances: [utterance] });
    }
    while (this.#contextFragments.size > 4_000) {
      const oldest = this.#contextFragments.keys().next().value;
      if (oldest === undefined) break;
      this.#contextFragments.delete(oldest);
    }
  }

  /** A new binding or cleared conversation cannot inherit pending context. */
  #clearContext(resetSequence = true): void {
    this.#cancelContextQuiet?.();
    this.#cancelContextQuiet = null;
    this.#contextFragments.clear();
    this.#requestUtterances.clear();
    if (resetSequence) this.#contextSequence = 0;
    this.#contextSendChain = Promise.resolve();
  }

  /**
   * Words that carry on a request already cut wait for a delegation to take them. If none has once
   * the user has been quiet for {@link MISSING_WORDS_GRACE_MS}, the voice model is told, once per request, that the agent
   * lacks them. A delegation still being cut may take them, so the wait starts again behind one.
   */
  #awaitMissingWords(): void {
    this.#cancelMissingWords = this.#setTimer(() => {
      this.#cancelMissingWords = null;
      const missing = this.#assembler.pendingContinuation();
      if (missing === null || missing.requestId === this.#missingWordsTold) return;
      if (this.#cutsPending > 0) {
        this.#awaitMissingWords();
        return;
      }
      this.#missingWordsTold = missing.requestId;
      this.#voiceAbout(missing.requestId, "thinking", missingWordsNote(this.#user().name, this.#phrases.name));
    }, MISSING_WORDS_GRACE_MS);
  }

  #dropMissingWords(): void {
    this.#cancelMissingWords?.();
    this.#cancelMissingWords = null;
  }

  /** Times a user fragment against the latest hand-over, within its window (timings only). */
  #timeSpeechAfterHandover(delta: InputTranscriptDeltaEvent): void {
    const after = this.#afterHandover;
    if (after === null) return;
    const sinceHandoverMs = this.#now() - after.at;
    if (sinceHandoverMs > SPEECH_AFTER_HANDOVER_WINDOW_MS || after.reported >= SPEECH_AFTER_HANDOVER_MAX) return;
    after.reported += 1;
    const startMinusOffsetMs = this.#assembler.absoluteMs(delta.start_ms) - after.offsetMs;
    const endMinusOffsetMs = this.#assembler.absoluteMs(delta.end_ms) - after.offsetMs;
    this.#emit({
      level: "debug",
      kind: "request.speech-after-handover",
      msg: `user speech arrived ${String(sinceHandoverMs)} ms after the hand-over, at ${String(startMinusOffsetMs)} to ${String(endMinusOffsetMs)} ms from the offset`,
      ids: { request: after.id },
      data: { sinceHandoverMs, startMinusOffsetMs, endMinusOffsetMs },
    });
  }

  /**
   * Cuts the request for delegation `id` at `mark`, after waiting for the user's turn to settle
   * when the delegation fell inside it; `delegatedAt` is when the delegation arrived, and `binding`
   * the binding it arrived in. Null, with nothing cut, when the bridge has been re-bound since.
   */
  async #cutRequest(id: string, mark: DelegationMark, delegatedAt: number, binding: number): Promise<RequestCut | null> {
    if (this.#isClosed()) return null;
    // A cut that would claim nothing may be a request whose words are still being transcribed.
    const waitFor = this.#assembler.userTurnOpenAt(mark) ? "turn-end" : this.#assembler.claimsAt(mark) ? null : "words";
    if (waitFor !== null) {
      const settled = await this.#settleSpeech(delegatedAt, waitFor);
      if (this.#isClosed()) return null;
      if (settled !== null) {
        this.#emit({
          level: "debug",
          kind: "request.settled",
          msg: `waited ${String(settled.waitedMs)} ms for ${waitFor === "turn-end" ? "the user's turn to end" : "the request's words"} (${String(settled.fragments)} fragments${settled.capped ? ", stopped at the cap" : ""})`,
          ids: { request: id },
          data: settled,
        });
      }
    }
    if (binding !== this.#bindings) return null;
    const cut = this.#assembler.takeRequest(mark, id);
    this.#lastCut = { id, delegatedAt, lateReported: false };
    return cut;
  }

  /**
   * Waits until no user fragment has arrived for the quiet window, or the cap counted from `since`
   * (the delegation) has passed, so a delegation queued behind another's wait never waits longer
   * in all. Waiting for a request's first `words`, the quiet window starts only with a fragment.
   * Null when settling is off (a cap of 0).
   */
  #settleSpeech(since: number, waitedFor: "turn-end" | "words"): Promise<SettleOutcome | null> {
    const { quietMs, capMs } = this.#deps.speechSettle ?? DEFAULT_SPEECH_SETTLE;
    if (capMs <= 0) return Promise.resolve(null);
    const remainingMs = Math.max(0, capMs - (this.#now() - since));
    if (remainingMs === 0) return Promise.resolve({ waitedFor, waitedMs: this.#now() - since, fragments: 0, lastFragmentMs: null, capped: true });
    return new Promise((resolve) => {
      let fragments = 0;
      let lastFragmentMs: number | null = null;
      let done = false;
      let cancelQuiet: () => void = () => undefined;
      let cancelCap: () => void = () => undefined;
      const closeWait = (): void => {
        if (done) return;
        done = true;
        this.#speechListeners.delete(onSpeech);
        this.#settleClosures.delete(closeWait);
        resolve(null);
      };
      this.#settleClosures.add(closeWait);
      const finish = (capped: boolean): void => {
        if (done) return;
        done = true;
        this.#settleClosures.delete(closeWait);
        cancelQuiet();
        cancelCap();
        this.#speechListeners.delete(onSpeech);
        resolve({ waitedFor, waitedMs: this.#now() - since, fragments, lastFragmentMs, capped });
      };
      const armQuiet = (): void => {
        cancelQuiet();
        cancelQuiet = this.#setTimer(() => {
          finish(false);
        }, quietMs);
      };
      const onSpeech = (): void => {
        fragments += 1;
        lastFragmentMs = this.#now() - since;
        armQuiet();
      };
      cancelCap = this.#setTimer(() => {
        finish(true);
      }, remainingMs);
      this.#speechListeners.add(onSpeech);
      if (waitedFor === "turn-end") armQuiet();
    });
  }

  /** Samples work context for the initial instructions, before the caller can be heard. */
  workBrief(): string | null {
    if (!this.#recapActive || !this.#sessionReachable) return null;
    const step = this.#workStep;
    const terminalWork = this.#deps.briefTerminalWork === true;
    return buildWorkBrief({
      scope: terminalWork ? "session" : "spoken",
      task: this.#workTask,
      activity: !terminalWork ? null : this.#sessionBusy ? "busy" : this.#workIdleObserved ? "idle" : null,
      step: step === null ? null : { text: step.text, ageSeconds: Math.max(0, Math.floor((this.#now() - step.atMs) / 1000)) },
      reports: this.#recapSays,
      question: this.#workQuestion,
      permission: this.#pending !== null ? "voice" : this.#terminalPermission ? "terminal" : null,
      codeword: this.#pending?.codeword ?? null,
    });
  }

  /**
   * A voice session started; `epochMs` is the wall-clock time of its 0 ms offset,
   * `userName` the name the call carries (null: none), used from now on wherever the router
   * refers to the user, and `instructions` the session instructions the voice model started
   * with, which never pass the router's exit, so the codewords they hold are noted here.
   * Transcript kept from an earlier session stays available, so a request
   * interrupted by a dropped call is still assembled from the speech after the last delegation.
   */
  onVoiceStarted(epochMs: number, userName: string | null, instructions = "", standbyEnabled = false): void {
    if (this.#isClosed()) return;
    this.#callGeneration += 1;
    this.#dropMissingWords();
    this.#earlyOutcomeWords.reset();
    this.#userName = userName;
    this.#assembler.beginSession(epochMs);
    this.#callSpeech = [];
    this.#usedCodewords.clear();
    this.#seenCodewords.clear();
    this.#noteCodewordsShown(instructions);
    this.#dropUnheard("call-ended");
    // Tier B on gpt-live-1.1 observed a speech-wake call answer its greeting before any session.resumed.
    this.#voicePaused = false;
    this.#standbyEnabled = standbyEnabled;
    this.#legacyMicrophone = "working";
    this.#wakeExchange = null;
    this.#voiceResumed = false;
    this.#replies.setVoicePaused(false);
    this.#recapActive = true;
    this.#recapSent = false;
  }

  /** Tracks standby so replies sent during it get a heard window when speech wakes the call. */
  onVoiceStandby(paused: boolean): void {
    if (this.#isClosed() || (paused ? this.#voicePaused : this.#voiceResumed)) return;
    this.#voicePaused = paused;
    this.#replies.setVoicePaused(paused);
    if (!paused) {
      this.#voiceResumed = true;
      this.#wakeExchange = {
        previousOutputEndMs: Math.max(this.#lastOutputEndMs, this.#assembler.absoluteMs(0)),
        firstOutputStartMs: null,
      };
      this.#releasePermissionForStandby("the call resumed before a voice decision");
      for (const [id, kind] of this.#standbyNotes) {
        if (kind === "commentary") this.#finishStandbyNote(id, "not-heard");
      }
      return;
    }
    this.#wakeExchange = null;
    this.#voiceResumed = false;
    const crossedPause = new Set<string>();
    const now = this.#now();
    for (const [clientEventId, { purpose, ids, acceptedAt }] of this.#commentaryAtPause) {
      if (acceptedAt !== undefined) {
        if (now - acceptedAt <= APPEND_PAUSE_RACE_MS) {
          crossedPause.add(clientEventId);
          this.#emit({
            level: "debug",
            kind: "voice.append-crossed-pause",
            msg: "recently acknowledged commentary crossed into standby",
            ids,
            data: { clientEventId, purpose },
          });
        }
        continue;
      }
      crossedPause.add(clientEventId);
      this.#emit({
        level: "warn",
        kind: "voice.append-crossed-pause",
        msg: "standby arrived before commentary acceptance; inference ordering is unknown",
        ids,
        data: { clientEventId, purpose },
      });
    }
    this.#replies.holdAcrossPause(crossedPause);
    for (const id of crossedPause) {
      // Consent questions pass to the terminal instead of waiting to be asked aloud.
      if (this.#commentaryAtPause.get(id)?.purpose === "permission-question") continue;
      const reply = this.#replies.replyForAppend(id);
      this.#noteWaiting(reply?.originalAppendId ?? id, reply === undefined ? "commentary" : "reply");
    }
    this.#commentaryAtPause.clear();
    this.#releasePermissionForStandby("the call entered standby before a voice decision");
  }

  /** Releases sent and deferred permissions at a standby boundary. */
  #releasePermissionForStandby(why: string): void {
    const released = this.#releasePermissionToTerminal(why);
    if (released !== null) {
      this.#terminalPermission = true;
      if (released.asked) this.#permissionNowInTerminal(released.delegationId);
      this.#playHeldSays();
    }
  }

  /** The sideband reported acceptance or rejection of a locally handed-off append. */
  onVoiceAppendSettled(clientEventId: string, rejection?: { readonly code: string }): void {
    const append = this.#commentaryAtPause.get(clientEventId);
    if (rejection !== undefined) {
      this.#commentaryAtPause.delete(clientEventId);
      if (this.#replies.replyForAppend(clientEventId) !== undefined) {
        this.#checkBufferedReplyContradiction();
        this.#replies.rejectAppend(clientEventId, rejection.code);
      } else if (this.#standbyNotes.get(clientEventId) === "commentary") {
        this.#finishStandbyNote(clientEventId, "append-rejected");
      }
      // Any other id is an append already settled, or a reply's first one after its re-offer went
      // out: that reply's own verdict settles it, and a refusal that late is not reported apart.
      return;
    }
    if (append === undefined) return;
    const now = this.#now();
    for (const [id, candidate] of this.#commentaryAtPause) {
      if (candidate.acceptedAt !== undefined && now - candidate.acceptedAt > APPEND_PAUSE_RACE_MS) {
        this.#commentaryAtPause.delete(id);
      }
    }
    append.acceptedAt ??= now;
  }

  /**
   * The voice session is accepting appends (`session.started` arrived). If the bridge still
   * holds conversation state, hand it to the session as silent background so the user is not
   * greeted by a blank slate. Nothing is spoken about it: the voice just greets and carries
   * the context into whatever the user says next.
   */
  onVoiceReady(): void {
    if (this.#isClosed()) return;
    const moved = this.#movedFrom;
    if (moved !== null && !moved.told && this.#voice({ kind: "thinking", delegationId: null, content: movedFromNote(moved.label, moved.status, this.#user().name, this.#phrases.terminology) })) {
      moved.told = true;
    }
    this.#sendRecap();
    this.#offerLeftByDrop();
    this.#tellLegacyMicrophoneLoss();
  }

  /** Compatibility path for the microphone owner when its page cannot play the disconnect tone. */
  onLegacyMicrophoneReport(lost: boolean): void {
    if (!lost) {
      this.#legacyMicrophone = "working";
    } else if (this.#legacyMicrophone === "working") {
      this.#legacyMicrophone = "lost";
    }
    this.#tellLegacyMicrophoneLoss();
  }

  #tellLegacyMicrophoneLoss(): void {
    if (this.#legacyMicrophone === "lost" && this.#voice({ kind: "commentary", delegationId: null, content: MICROPHONE_LOST_NOTE })) {
      this.#legacyMicrophone = "announced";
    }
  }

  /**
   * Briefs a resumed voice session with the retained conversation, once per call, as silent
   * background (see {@link onVoiceReady}).
   */
  #sendRecap(): void {
    if (this.#recapSent) return;
    const requests = this.#ledger.inFlight().filter((r) => this.#recapRequests.has(r.id));
    const recap = buildRecap({
      agentName: this.#phrases.terminology.name,
      turns: this.#assembler.turns(),
      sayText: this.#recapSays.at(-1) ?? null,
      openTurn: this.#openTurn !== null && this.#recapTurn,
      waiting: requests.filter((r) => r.state !== "taken-up").length,
      takenUp: requests.filter((r) => r.state === "taken-up").length,
      gap: this.#gap,
      codeword: this.#pending?.codeword ?? null,
    });
    if (recap === null) {
      this.#recapSent = true;
      this.#gap = null;
      return;
    }
    if (!this.#voice({ kind: "instructions", delegationId: null, content: recap })) return;
    this.#recapSent = true;
    this.#gap = null;
    this.#emit({
      level: "info",
      kind: "conversation.resumed",
      msg: "resumed voice session briefed with the retained conversation",
      ids: this.#requestIds(),
      data: {},
    });
  }

  /**
   * Offers the reply the previous call's drop left unheard ({@link #leftByDrop}), after the recap
   * so the voice model has the conversation first. It is then followed like any reply, as its
   * last offer; held like any reply while a permission waits.
   */
  #offerLeftByDrop(): void {
    const reply = this.#leftByDrop;
    if (reply === null) return;
    this.#leftByDrop = null;
    if (this.#pending !== null) {
      this.#heldReoffers.push({ reply, reason: "dropped" });
      return;
    }
    this.#reoffer(reply, "dropped");
  }

  /**
   * The voice session ended; drop voice-specific state but keep the transcript (see
   * {@link onVoiceStarted}). Use {@link endConversation} to forget the latter. A permission held
   * for a voice verdict goes to the terminal, since nobody is left to say the phrase. The requests
   * in flight stay tracked until the agent finishes them: hanging up leaves the agent working, and
   * the user spoke them before they hung up. Their progress appends stay suppressed; a new call
   * can receive numeric lifecycle facts as silent background for catch-up when asked.
   * `dropped`: the call ended without the user choosing to end it (which endings count is the
   * bridge's decision, made in one place in `server.ts`), as opposed to a hang-up, a replacement
   * or a handoff; only then is the latest reply it ended on unheard kept for the next call
   * ({@link #leftByDrop}).
   */
  onVoiceEnded(end: { readonly dropped: boolean } = { dropped: false }): void {
    if (this.#isClosed()) return;
    this.#callGeneration += 1;
    this.#dropMissingWords();
    // No later fragment can extend the tail after the call ends. It can veto earlier evidence
    // even if its last words arrived without a sentence terminator.
    const tail = this.#splitter.flushStamped();
    if (tail !== null) this.#replies.checkContradiction(tail);
    if (this.#recapActive) this.#gap ??= { turnsEnded: 0, requestsEnded: 0, notTakenUp: 0, trackingLost: 0 };
    this.#earlyOutcomeWords.reset();
    this.#cancelQuietTimer?.();
    this.#cancelQuietTimer = null;
    this.#cancelHangUp?.();
    this.#cancelHangUp = null;
    this.#lastOutputEndMs = Number.NEGATIVE_INFINITY;
    this.#lastOutputFragmentEndMs = Number.NEGATIVE_INFINITY;
    this.#audioUntil = Number.NEGATIVE_INFINITY;
    this.#voicedReplyAudioUntil = Number.NEGATIVE_INFINITY;
    this.#sentenceStartMs = null;
    for (const record of this.#ledger.inFlight()) {
      this.#outlivedCall.add(record.id);
      this.#emit({
        level: "warn",
        kind: "request.voice-ended",
        msg: `the call ended while the request was ${record.state}; it stays tracked, but nothing more about it will be spoken`,
        ids: { request: record.id },
        data: {},
      });
    }
    this.#dropUnheard("call-ended");
    this.#voicePaused = false;
    this.#wakeExchange = null;
    this.#voiceResumed = false;
    this.#commentaryAtPause.clear();
    this.#endedByDrop = end.dropped
      ? (this.#rejectedStandbyReply === null ? [] : [this.#rejectedStandbyReply])
      : null;
    this.#rejectedStandbyReply = null;
    try {
      this.#replies.callEnded();
      if (this.#releasePermissionToTerminal("the call ended") !== null) this.#terminalPermission = true;
      this.#dropHeldSays("call-ended");
      for (const id of this.#standbyNotes.keys()) this.#finishStandbyNote(id, "not-heard");
      this.#latestReplyAppendId = null;
      this.#keepLeftByDrop(this.#endedByDrop ?? []);
    } finally {
      // Settled here, not after the keep, so every held reply of this drop is told something even
      // if a step above threw: dropped, when the keep did not decide to keep it.
      this.#settleHeldEndedByDrop();
      this.#endedByDrop = null;
    }
    this.#splitter.flush();
    // Shown on the first call after the move that was ready; this was it.
    if (this.#movedFrom?.told === true) this.#movedFrom = null;
    this.#statusChanged();
  }

  /**
   * Keeps, of the replies a dropped call ended on unheard, the one first offered last, if the model has
   * been offered it only once: one already offered again has had its two offers, unless the
   * provider refused the first and the model never received that one. Nothing ended unheard
   * leaves a reply kept from an earlier drop, never offered since, as it was.
   */
  #keepLeftByDrop(ended: readonly TrackedReply[]): void {
    const latest = ended.reduce<TrackedReply | null>((last, reply) => (last === null || firstOffered(reply) >= firstOffered(last) ? reply : last), null);
    if (latest === null) return;
    const spent = latest.reoffer && latest.replacesRefusedOffer !== true;
    this.#leftByDrop = spent ? null : latest;
    if (spent) return;
    this.#deps.replyKept?.(latest.text, latest.requestId);
    this.#emit({
      level: "debug",
      kind: "request.reply-kept",
      msg: "the call dropped before the reply was spoken; kept to offer on the next call",
      ids: optional({ request: latest.requestId }, true),
      data: {},
    });
  }

  /**
   * Tells each reply held when a dropped call ended how it ended: the one kept for the next call
   * is kept, every other is dropped unspoken.
   */
  #settleHeldEndedByDrop(): void {
    for (const [reply, held] of this.#heldEndedByDrop) {
      if (this.#leftByDrop === reply) held.settled?.({ kind: "kept" });
      else this.#sayDropped(held, "call-ended");
    }
    this.#heldEndedByDrop.clear();
  }

  /**
   * the agent sent a reply that no call could take, because none is live: it is neither spoken nor
   * kept, but it is newer than a reply kept from a dropped call, which therefore is not offered.
   */
  onSayWithoutCall(): void {
    if (this.#isClosed()) return;
    this.#newerReplySent();
  }

  /**
   * the agent sent a newer reply: only the latest reply is offered after a drop, so a reply kept from
   * one, or its offer held behind a permission at the next call's start, is let go, whatever
   * request either answers.
   */
  #newerReplySent(): void {
    this.#latestReplyAppendId = null;
    this.#rejectedStandbyReply = null;
    this.#releaseLeftByDrop("newer-reply");
    const held = this.#heldReoffers.filter((h) => h.reason === "dropped");
    if (held.length === 0) return;
    this.#heldReoffers = this.#heldReoffers.filter((h) => h.reason !== "dropped");
    for (const { reply } of held) this.#emitReleased(reply, "newer-reply");
  }

  /** Lets the kept reply go unoffered, because of `why`. */
  #releaseLeftByDrop(why: "newer-reply" | "re-bound" | "conversation-ended"): void {
    const reply = this.#leftByDrop;
    if (reply === null) return;
    this.#leftByDrop = null;
    this.#emitReleased(reply, why);
  }

  /** Records that `reply`, kept from a dropped call, will not be offered, because of `why`. */
  #emitReleased(reply: TrackedReply, why: "newer-reply" | "re-bound" | "conversation-ended" | "voice-refused"): void {
    const reasons = {
      "newer-reply": `${this.#phrases.terminology.name} sent a newer reply`,
      "re-bound": "the bridge was bound to another session",
      "conversation-ended": "the conversation was ended",
      "voice-refused": "the voice session did not take it",
    } as const;
    this.#emit({
      level: "debug",
      kind: "request.reply-released",
      msg: `the reply kept from the dropped call will not be offered: ${reasons[why]}`,
      ids: optional({ request: reply.requestId }, true),
      data: { why },
    });
  }

  // ---------------------------------------------------------------- server → router

  /**
   * The bridge was bound to a session: another one, or the same one again (`sameSession`).
   * `previous` is the binding it replaced, with its adapter still open: what the router knew about
   * that binding no longer holds, and its requests end there. Its busy state and turn are not the
   * new binding's. A request the session had taken up ends `stopped-following` (the agent has it,
   * and the voice model is told so silently). One it had not is withdrawn through the previous
   * adapter: taken back, it ends undelivered and the voice model is told it may not have run; one
   * the adapter had already handed over (claimed by the plugin, or posted to the inbox) cannot be
   * taken back, so it too ends `stopped-following`, waiting for the agent there. A permission held for
   * the previous binding goes to that session's terminal. Another session starts with no last
   * request, and no state published during the bind shows it one of the previous session's; the
   * same session keeps its own. When a move to another session leaves the previous session's last
   * request not yet started there, the new binding records it as {@link movedFrom}, by the
   * previous session's label and with what the move did with it.
   * Nothing said before the bind, by the user or the voice model, is carried into the new
   * binding's requests or recap. A disconnected conversation keeps observing the gap in the new
   * binding, with none of the previous binding's facts or quotation eligibility.
   */
  /** A clear starts a new conversation while pending claims keep their original deadline. */
  onSessionCleared(): void {
    this.onSessionBound({ sameSession: false, previous: null, preservePending: true });
    this.#voice({ kind: "instructions", delegationId: null, content: `The ${this.#phrases.terminology.sessionName} session was cleared. Do not speak as if earlier work is still in this session. Do not announce the clear unless asked.` });
  }

  /** Applies adapter teardown dispositions and returns notices for the issuing call. */
  settleDelivery(policy: DeliveryPolicy, call: symbol | undefined, reason: SettlementReason): SettlementNotice[] {
    if (this.#isClosed()) return [];
    const notices: SettlementNotice[] = [];
    const settlement = policy.settle(reason);
    for (const capture of settlement.captures) {
      this.#emit({ level: "warn", kind: "request.undelivered", msg: capture.why,
        ids: { request: capture.id }, data: { reason: settlement.reason, sinceHandoverMs: 0 } });
      if (capture.call === call) notices.push(capture.notice);
    }
    this.#bindings += 1;
    this.#sessionBusy = false;
    this.#forgetTurn();
    this.#movedFrom = null;
    this.#releaseLeftByDrop("conversation-ended");
    for (const record of this.#ledger.inFlight()) {
      const delivery = settlement.delivery(record.id, this.#requestWords.get(record.id) ?? "");
      if (call !== undefined && delivery?.call === call && delivery.notice !== undefined) notices.push(delivery.notice);
      if (record.state === "taken-up" || (delivery?.receipt === "uncertain" && record.state === "delivered")) {
        this.#stopFollowing(record, false, { reason: settlement.reason, why: delivery?.followWhy ?? settlement.followWhy });
      } else {
        this.#undeliver(record.id, { reason: settlement.reason, why: settlement.withdrawWhy, withdraw: false, tell: null });
      }
    }
    this.#statusChanged();
    return notices;
  }

  onSessionBound(binding: { readonly sameSession: boolean; readonly previous: EndingBinding | null; readonly preservePending?: boolean }): void {
    if (this.#isClosed()) return;
    // A binding boundary invalidates both the words and the speech evidence that could authorize
    // them; output arriving afterward starts a fresh sentence timeline for the new binding.
    this.#cancelQuietTimer?.();
    this.#cancelQuietTimer = null;
    this.#splitter.flush();
    this.#lastOutputEndMs = Number.NEGATIVE_INFINITY;
    this.#lastOutputFragmentEndMs = Number.NEGATIVE_INFINITY;
    this.#sentenceStartMs = null;
    this.#lastOutputAt = Number.NEGATIVE_INFINITY;
    this.#audioUntil = Number.NEGATIVE_INFINITY;
    this.#voicedReplyAudioUntil = Number.NEGATIVE_INFINITY;
    this.#callSpeech = [];
    const observingGap = this.#gap !== null;
    this.#clearRecap();
    if (observingGap) this.#gap = { turnsEnded: 0, requestsEnded: 0, notTakenUp: 0, trackingLost: 0 };
    this.#sessionBusy = false;
    this.#sessionReachable = true;
    this.#lastSessionActivityAt = Number.NEGATIVE_INFINITY;
    this.#bindings += 1;
    this.#clearContext();
    this.#forgetTurn();
    // What another session's requests came to is that session's: the new binding starts clean,
    // before any of them ends and the state is republished.
    if (!binding.sameSession) {
      this.#lastEndedInBinding = null;
      this.#closingBinding = true;
    }
    let notStarted: { readonly id: string; readonly status: MovedRequestStatus } | null = null;
    try {
      for (const record of this.#ledger.inFlight()) {
        if (record.state === "taken-up") {
          this.#stopFollowing(record, binding.sameSession);
          continue;
        }
        if (binding.preservePending === true) continue;
        const disposition = (binding.previous?.adapter.deliveryPolicy ?? this.#deps.unboundDelivery)
          .onRebind(record.id, record.state === "delivered");
        if (disposition === "handed-over") {
          // Handed over and beyond recall: the session has it and runs it after its current work.
          notStarted = { id: record.id, status: "handed-over" };
          this.#stopFollowing(record, binding.sameSession);
          continue;
        }
        notStarted = { id: record.id, status: "withdrawn" };
        this.#undeliver(record.id, {
          reason: "re-bound",
          why: `not confirmed ${this.#sinceHandover(record)} when the bridge was re-bound${disposition === "withdrawn" ? "; withdrawn from the session" : ", before it was handed over"}`,
          withdraw: false,
          tell: reboundTell(this.#user().name, this.#phrases.terminology),
        });
      }
    } finally {
      this.#closingBinding = false;
    }
    if (!binding.sameSession) {
      this.#movedFrom =
        notStarted === null || binding.previous === null
          ? null
          : { label: binding.previous.label, request: notStarted.id, status: notStarted.status, told: false };
      this.#statusChanged();
    }
    this.#dropUnheard("re-bound");
    const preserveReplies = binding.sameSession && (this.#standbyEnabled || this.#voicePaused);
    if (!preserveReplies) {
      if (!binding.sameSession) {
        for (const reply of this.#replies.pending()) this.#replyUnheard(reply, "re-bound");
        this.#releaseLeftByDrop("re-bound");
      }
      this.#replies.clear();
      // The prior session's text must never reach the new binding's terminal.
      for (const id of this.#standbyNotes.keys()) this.#finishStandbyNote(id, "not-heard");
      this.#latestReplyAppendId = null;
      this.#rejectedStandbyReply = null;
    }
    this.#assembler.beginBinding(this.#now());
    this.#dropMissingWords();
    this.#afterHandover = null;
    this.#spokenSays.length = 0;
    if (binding.preservePending === true) {
      const surviving = new Set(this.#ledger.inFlight().map((record) => record.id));
      for (const id of this.#requestWords.keys()) {
        if (!surviving.has(id)) {
          this.#requestWords.delete(id);
        }
      }
    } else {
      this.#requestWords.clear();
    }
    const released = this.#releasePermissionToTerminal("the bridge was re-bound");
    if (released?.asked === true) this.#permissionNowInTerminal(released.delegationId);
    if (preserveReplies) this.#playHeldSays();
    else this.#dropHeldSays("re-bound");
  }

  /**
   * The bound session is no longer reachable (its process exited or its inbox socket is gone).
   * Its turn is over, and no confirmation or Stop will come from it: a request it had taken up
   * ends `unfinished` (it may not have finished), one it had not ends undelivered and withdrawn,
   * and the voice model is told about each.
   */
  #onSessionUnreachable(): void {
    this.#sessionBusy = false;
    this.#clearWorkBrief();
    this.#forgetTurn();
    for (const record of this.#ledger.inFlight()) {
      if (record.state === "taken-up") {
        this.#emit({
          level: "warn",
          kind: "request.session-gone",
          msg: "the session went away before its turn ended",
          ids: { request: record.id },
          data: {},
        });
        // the agent had it, so it is not "not received": it may not have finished.
        if (this.#ledger.unfinish(record.id)) {
          this.#voiceAbout(record.id, "commentary", `${this.#phrases.terminology.sessionName}'s session is no longer running, so the request may not have finished. Tell ${this.#user().name}.`);
          this.#outlivedCall.delete(record.id);
        }
      } else {
        this.#undeliver(record.id, {
          reason: "session-gone",
          why: "its session is no longer running",
          withdraw: true,
          tell: `The request never started: its session is no longer running. Tell ${this.#user().name} and offer to try again.`,
        });
      }
    }
    const released = this.#releasePermissionToTerminal("the session is no longer reachable");
    if (released?.asked === true) this.#permissionNowInTerminal(released.delegationId);
    this.#playHeldSays();
  }

  /**
   * Stops following every reply offered so far, without a verdict, for a graceful stop of the
   * call. From the moment a stop begins the router is given none of the model's speech, so no
   * reply could be judged heard; following them would only offer each a second time over the
   * closing notice, or while the stop waits for the call to take it, and then record it unheard at
   * the hang-up.
   */
  stopFollowingReplies(): void {
    if (this.#isClosed()) return;
    this.#replies.clear();
    this.#heldReoffers = [];
  }

  /**
   * The user ended the conversation (as opposed to hanging up): nothing said so far should
   * feed the next session's first delegation, and no reply kept from a dropped call is offered.
   */
  endConversation(): void {
    if (this.#isClosed()) return;
    this.#conversation += 1;
    this.#bindings += 1;
    this.#releaseLeftByDrop("conversation-ended");
    this.#earlyOutcomeWords.reset();
    this.#assembler.clear();
    this.#dropMissingWords();
    // A late receipt can still reach the same adapter; do not reuse its sequence.
    this.#clearContext(false);
    this.#spokenSays.length = 0;
    this.#clearRecap();
    this.#recapActive = false;
  }

  /** Forget work and recap provenance; request tracking and transcript assembly have their own owners. */
  #clearRecap(): void {
    this.#recapRequests.clear();
    this.#recapTurn = false;
    this.#clearWorkBrief();
    this.#gap = null;
  }

  /** Discards excerpts and activity evidence when their session can no longer vouch for them. */
  #clearWorkBrief(): void {
    this.#recapSays.length = 0;
    this.#workTask = null;
    this.#workStep = null;
    this.#workIdleObserved = false;
    this.#workQuestion = null;
    this.#terminalPermission = false;
  }

  /**
   * Whether text the session produced now may be kept for the brief. The user's choice applies to
   * every turn, since a prompt typed during a spoken turn can join it.
   */
  #mayBriefTerminalWork(): boolean {
    return this.#deps.briefTerminalWork === true && this.#recapActive && this.#sessionReachable &&
      (this.#openTurn === null || this.#recapTurn);
  }

  /** A received prompt supersedes pending context. An acknowledgment can carry on the same work. */
  #observeWorkRequest(words: string): void {
    if (!this.#recapActive || !this.#sessionReachable) return;
    const excerpt = untrustedText(redact(maskReplyTokens(words)), 240);
    if (excerpt === "") return;
    const wasWaitingForAnswer = this.#workQuestion !== null;
    this.#supersedePendingWork();
    const normalized = excerpt.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    // Bare acknowledgments and selections depend on an earlier topic. Short task requests such
    // as "fix tests" still carry their own topic.
    const answer = /^(?:(?:yes|no|yeah|yep|sure|ok|okay|please|thanks|thank you|continue|go ahead|go for it|proceed|do it|do that|sounds good)(?: |$))+$|^(?:option (?:[a-z]|\d+)|\d+)$/u;
    // A bare value can answer an open question. Without that context, a one-word prompt can be a
    // task of its own. Keep the length bound for languages that do not separate words with spaces.
    const shortAnswer = wasWaitingForAnswer && !normalized.includes(" ") && Array.from(normalized).length <= 12;
    if (normalized !== "" && !shortAnswer && !answer.test(normalized)) this.#workTask = excerpt;
  }

  /** A newer prompt settles the step, question and terminal permission before it, whatever it says. */
  #supersedePendingWork(): void {
    this.#workStep = null;
    this.#workQuestion = null;
    this.#terminalPermission = false;
  }

  /**
   * A typed prompt is a work topic only when the user lets the brief hold terminal work. Otherwise
   * its words are never read here; only the fact of a newer prompt counts.
   */
  #observeTypedPrompt(words: string): void {
    if (this.#deps.briefTerminalWork === true) this.#observeWorkRequest(words);
    else this.#supersedePendingWork();
  }

  /**
   * A command starts work of its own that the brief cannot describe. No topic is better than
   * presenting the one before it as current, whatever the user lets the brief hold.
   */
  #observeUserCommand(): void {
    this.#supersedePendingWork();
    this.#workTask = null;
  }

  // ---------------------------------------------------------------- agent → router

  onAgentEvent(event: AgentEvent): void {
    if (this.#isClosed()) return;
    if (event.kind === "agent.changed") {
      // A change of description is the bridge's view of the session, not activity in it.
      this.#onAgentChanged(event.description.session.reachable);
      return;
    }
    this.#lastSessionActivityAt = this.#now();
    switch (event.kind) {
      case "tool.used":
        // A subagent's tool shows the subagent at work; a background one outlives the turn.
        if (!event.bySubagent) {
          this.#sessionBusy = true;
          this.#workIdleObserved = false;
          this.#terminalPermission = false;
          if (this.#mayBriefTerminalWork()) {
            this.#workStep = { text: untrustedText(redact(maskReplyTokens(event.summary)), 240), atMs: this.#lastSessionActivityAt };
          }
        }
        this.#onToolUsed(event.summary);
        return;
      case "turn.finished":
        this.#workIdleObserved = true;
        this.#terminalPermission = false;
        if (this.#mayBriefTerminalWork()) {
          this.#workQuestion = possibleQuestion(event.finalText) ?? this.#workQuestion;
        }
        this.#onStop(event.finalText);
        return;
      case "permission.requested":
        this.#onPermissionRequest(event);
        return;
      case "permission.withdrawn":
        this.#onPermissionWithdrawn(event.id, event.terminalPrompt === true);
        return;
      case "agent.idle":
        // The agent waits for the user's input: whatever turn was running is over, even one that
        // ended without a Stop (an interrupt in the terminal), so its requests are answered.
        this.#sessionBusy = false;
        this.#workIdleObserved = true;
        this.#terminalPermission = false;
        this.#closeTurn(null);
        this.#logNotice(event.reason);
        return;
      case "agent.notice":
        this.#onNotice(event.category, event.message);
        return;
      case "turn.started":
        // A start signal while a turn is open joins it: a prompt queued mid-turn may be folded in.
        this.#sessionBusy = true;
        this.#workIdleObserved = false;
        if (event.userPrompt !== undefined) this.#observeTypedPrompt(event.userPrompt);
        if (event.userCommand === true) this.#observeUserCommand();
        this.#openTurnIfNone(event.requestId === null ? this.#recapActive : this.#recapRequests.has(event.requestId));
        this.#emit({
          level: "info",
          kind: "session.prompt-submitted",
          msg: `prompt submitted in the session (${event.requestId === null ? "not a spoken request" : `request ${event.requestId}`})`,
          ids: this.#requestIds(event.requestId),
          data: { spoken: event.requestId !== null },
        });
        if (event.requestId !== null) this.#onRequestReceived(event.requestId, "hook");
        return;
      case "request.offered": {
        const offered = this.#phrases.offered;
        if (offered !== null && this.#toldQueued.has(event.requestId)) this.#voiceAbout(event.requestId, "thinking", offered);
        return;
      }
      case "request.taken-up":
        // The adapter has evidence of delivery to its session.
        this.#sessionBusy = true;
        this.#workIdleObserved = false;
        this.#openTurnIfNone(this.#recapRequests.has(event.requestId));
        this.#onRequestReceived(event.requestId, this.#phrases.entrySource);
        return;
      case "request.reoffered":
        if (this.#inFlight(event.requestId)?.turn === null) {
          this.#deliveryAttemptAt.set(event.requestId, this.#now());
          this.#armWindow(event.requestId);
        }
        return;
      case "request.dropped":
        this.#onRequestDropped(event.requestId, event.reason);
        return;
    }
  }

  /** The adapter re-described the session; a change to unreachable ends what was in flight there. */
  #onAgentChanged(reachable: boolean): void {
    const wasReachable = this.#sessionReachable;
    this.#sessionReachable = reachable;
    if (wasReachable && !reachable) this.#onSessionUnreachable();
  }

  // ---------------------------------------------------------------- the ledger and turns

  /** Records a ledger transition as its event, timed from the handover, and republishes status. */
  #onTransition(record: RequestRecord, transition: RequestTransition): void {
    if (isEnded(transition.state)) {
      this.#deliveryAttemptAt.delete(record.id);
      this.#requestUtterances.delete(record.id);
      if (this.#recapRequests.delete(record.id) && this.#gap !== null) {
        if (transition.state === "answered") this.#gap.requestsEnded += 1;
        else if (record.turn === null) this.#gap.notTakenUp += 1;
        else this.#gap.trackingLost += 1;
      }
      this.#earlyOutcomeWords.end(record.id);
      this.#toldQueued.delete(record.id);
      // A request the bridge stopped following is not a delivery outcome any surface is shown.
      if (transition.state !== "stopped-following" && !this.#closingBinding) {
        this.#lastEndedInBinding = { id: record.id, delivery: transition.state };
      }
    }
    if (transition.state === "queued") {
      this.#earlyOutcomeWords.begin(record.id);
      // A request made here is now the last one to report on.
      this.#movedFrom = null;
    }
    this.#statusChanged();
    // Recorded by #undeliver and #stopFollowing, each with its reason, and as request.session-gone.
    if (transition.state === "undelivered" || transition.state === "stopped-following" || transition.state === "unfinished") return;
    const durMs = transition.at - record.handedOverAt;
    const ids = { request: record.id };
    switch (transition.state) {
      case "queued":
        this.#emit({ level: "info", kind: TRANSITION_EVENTS.queued, msg: "queued for hand-over", ids, data: {}, durMs });
        return;
      case "delivered":
        this.#emit({ level: "info", kind: TRANSITION_EVENTS.delivered, msg: "delivered; waiting for the session to take it up", ids, data: {}, durMs });
        return;
      case "taken-up":
      case "answered": {
        const turn = record.turn ?? 0;
        const msg = transition.state === "answered" ? `answered: turn ${String(turn)} ended`
          : this.#phrases.entered(turn);
        this.#emit({ level: "info", kind: TRANSITION_EVENTS[transition.state], msg, ids, data: { turn }, durMs });
        return;
      }
    }
  }

  /** The record for `id` while it is in flight, or null. */
  #inFlight(id: string): RequestRecord | null {
    return this.#ledger.inFlight().find((r) => r.id === id) ?? null;
  }

  /** Whether `id` is in flight or among the ended requests the ledger remembers. */
  #known(id: string): boolean {
    return this.#inFlight(id) !== null || this.#ledger.recent().some((r) => r.id === id);
  }

  /** The requests handed over and not yet taken up, oldest first. */
  #waiting(): readonly RequestRecord[] {
    return this.#ledger.inFlight().filter((r) => r.state === "queued" || r.state === "delivered");
  }

  /** The current turn's most recently taken-up open request: whom the agent's activity belongs to. */
  #attributionTarget(): RequestRecord | null {
    return this.#openTurn === null ? null : this.#ledger.mostRecentlyTakenUp(this.#openTurn);
  }

  /**
   * The one request the current status or a stop concerns: the request in scope ({@link requestInScope}),
   * else the oldest in flight, else null.
   */
  #activeProjection(): string | null {
    return this.#attributionTarget()?.id ?? this.#ledger.inFlight()[0]?.id ?? null;
  }

  /** Opens the next observed turn, retaining whether it belongs to the current recap scope. */
  #openTurnIfNone(recapEligible = this.#recapActive): number {
    if (this.#openTurn === null) {
      this.#turnCount += 1;
      this.#openTurn = this.#turnCount;
      this.#recapTurn = recapEligible;
      this.#saidInTurn = false;
    }
    return this.#openTurn;
  }

  /** Forgets the open turn without answering anything: its requests are being ended otherwise. */
  #forgetTurn(): void {
    this.#openTurn = null;
    this.#recapTurn = false;
    this.#saidInTurn = false;
  }

  /**
   * Ends the open turn and answers every request it took up; returns how many. `finalText` is the
   * turn's last assistant message when a Stop ended it, or null when the turn is known to be over
   * some other way (an idle notice, an interrupt, a long silence); only a Stop tells the voice
   * model the turn finished: that what the agent said is its result, or, when it said nothing, how
   * its written answer begins.
   */
  #closeTurn(finalText: string | null): number {
    const turn = this.#openTurn;
    const said = this.#saidInTurn;
    if (turn !== null && this.#recapTurn && this.#gap !== null) this.#gap.turnsEnded += 1;
    this.#forgetTurn();
    if (turn === null) return 0;
    const records = this.#ledger.openForTurn(turn);
    const last = this.#ledger.mostRecentlyTakenUp(turn);
    const phrases = this.#phrases;
    for (const record of records) {
      this.#emit({
        level: "info",
        kind: "request.turn-ended",
        msg: phrases.finishedLog(said),
        ids: { request: record.id },
        data: { summary: said ? "spoken" : "silent" },
      });
      this.#ledger.answer(record.id);
    }
    if (finalText !== null && last !== null) {
      const excerpt = untrustedText(finalText, STOP_EXCERPT_CHARS);
      const safeExcerpt = containsTriggerPhrase(excerpt, this.#pending?.codeword ?? null) ? null : excerpt;
      this.#voiceAbout(last.id, "thinking", phrases.finished(said, this.#user().name, safeExcerpt));
    }
    for (const record of records) this.#outlivedCall.delete(record.id);
    return records.length;
  }

  /**
   * Retires a request whose receipt was confirmed or could no longer be ruled out.
   * On rebind, this method sends the voice model the note for a move within or between sessions.
   * During delivery settlement, it records the disposition and the settlement caller reports
   * the teardown notice to the issuing call.
   */
  #stopFollowing(record: RequestRecord, sameSession: boolean, settlement?: { readonly reason: ReturnType<DeliveryPolicy["settle"]>["reason"]; readonly why: string }): void {
    const sinceHandoverMs = this.#msSinceHandover(record);
    const turn = record.turn;
    if (!this.#ledger.stopFollowing(record.id)) return;
    const reason = settlement?.reason ?? "re-bound";
    this.#emit({
      level: "info",
      kind: "request.stopped-following",
      msg: settlement?.why ?? `${turn === null ? "handed over and not yet started" : `taken up in turn ${String(turn)}`}; no longer followed after a re-bind, and still with ${this.#phrases.terminology.name} in that session`,
      ids: { request: record.id },
      data: { reason, turn, sinceHandoverMs },
      durMs: sinceHandoverMs,
    });
    if (settlement === undefined) this.#voiceAbout(record.id, "thinking", stoppedFollowingNote(this.#user().name, turn !== null, sameSession, this.#phrases.terminology));
    this.#outlivedCall.delete(record.id);
  }

  /**
   * Ends request `id` undelivered: withdraws it first when `withdraw` (so an offer still held for
   * the plugin cannot be claimed later), records why, and tells the voice model `tell`, unless
   * null. Does nothing once the request has ended.
   */
  #undeliver(
    id: string,
    how: { readonly reason: UndeliveredReason; readonly why: string; readonly withdraw: boolean; readonly tell: string | null },
  ): void {
    const record = this.#inFlight(id);
    if (record === null) return;
    if (how.withdraw) this.#deps.agent()?.withdraw(id);
    this.#deps.agent()?.stopFollowing(id);
    const sinceHandoverMs = this.#msSinceHandover(record);
    this.#ledger.undeliver(id);
    this.#emit({
      level: "warn",
      kind: "request.undelivered",
      msg: `${how.why}${how.withdraw ? "; withdrawing it" : ""}`,
      ids: { request: id },
      data: { reason: how.reason, sinceHandoverMs },
      durMs: sinceHandoverMs,
    });
    if (how.tell !== null) this.#voiceAbout(id, "commentary", how.tell);
    this.#outlivedCall.delete(id);
  }

  // ---------------------------------------------------------------- delivery confirmation

  /**
   * Starts (or restarts) request `requestId`'s own window in which the session must report it
   * taken up. Other requests' windows are untouched.
   */
  #armWindow(requestId: string, extensionMs?: number): void {
    const record = this.#inFlight(requestId);
    const override = this.#deps.deliveryConfirmMs;
    const request = { id: requestId, ...(override === undefined ? {} : { windowMs: override }) };
    const elapsed = record !== null && extensionMs === undefined ? this.#now() - this.#attemptStartedAt(record) : null;
    // A callback can retire the request before registration. The timer still lapses normally.
    const windowMs = extensionMs ?? this.#delivery.confirmWindowMs(request, elapsed);
    const cancel = this.#setTimer(() => {
      this.#onWindowLapsed(requestId, windowMs);
    }, windowMs);
    this.#ledger.setWindow(requestId, { cancel });
  }

  /** Reoffers have their own attempt start without rewriting the original handover time. */
  #attemptStartedAt(record: RequestRecord): number {
    return this.#deliveryAttemptAt.get(record.id) ?? record.handedOverAt;
  }

  /** An unstarted host-owned prompt is not evidence of non-receipt or successful cancellation. */
  #neverStartedNote(): string {
    return `The request never started while the bridge was following it. Tell ${this.#user().name} and offer to try again. The host may still start it later; this deadline does not cancel it.`;
  }

  /** How long ago `record` was handed over, worded for the log. */
  #sinceHandover(record: RequestRecord): string {
    return `${String(this.#msSinceHandover(record))} ms after handover`;
  }

  /** How long ago `record` was handed over, in milliseconds. */
  #msSinceHandover(record: RequestRecord): number {
    return this.#now() - record.handedOverAt;
  }

  /** `via` names who reported the request taken up: its prompt report or its plugin. */
  #onRequestReceived(requestId: string, via: EntrySource): void {
    const { entryLabel, entryLog } = this.#phrases;
    const source = entryLabel(via);
    const record = this.#inFlight(requestId);
    if (record?.state === "taken-up") return; // hook and plugin both report: the second is routine
    if (record === null) {
      // A report after its turn already answered it is routine too. One for a request the bridge
      // gave up on is not: it may be running after the user was told it was lost.
      if (this.#ledger.recent().some((r) => r.id === requestId && r.state === "answered")) return;
      this.#emit({
        level: "warn",
        kind: "request.entered-late",
        msg: `${source} reports it entered, but the bridge was no longer waiting for it`,
        ids: { request: requestId },
        data: { via },
      });
      return;
    }
    const sinceHandoverMs = this.#msSinceHandover(record);
    const words = this.#requestWords.get(requestId);
    if (words !== undefined && this.#recapRequests.has(requestId)) this.#observeWorkRequest(words);
    this.#ledger.clearWindow(requestId);
    this.#ledger.takenUp(requestId, this.#openTurnIfNone(this.#recapRequests.has(requestId)));
    if (this.#recapRequests.has(requestId)) this.#recapTurn = true;
    if (this.#toldQueued.delete(requestId)) this.#voiceAbout(requestId, "thinking", this.#phrases.started);
    this.#emit({
      level: "info",
      kind: "request.entered",
      msg: entryLog(via, sinceHandoverMs),
      ids: { request: requestId },
      data: { via, sinceHandoverMs },
    });
    for (const utterance of this.#requestUtterances.get(requestId) ?? []) this.#emit({ level: "debug", kind: "utterance.entered", msg: "utterance request entered", ids: { request: requestId }, data: { utterance, atMs: this.#now() } });
    this.#requestUtterances.delete(requestId);
  }

  #onRequestDropped(requestId: string, reason: string): void {
    const record = this.#inFlight(requestId);
    if (record === null || record.state === "taken-up") {
      this.#emit({
        level: "warn",
        kind: "request.refused-late",
        msg: `the session's ${this.#phrases.terminology.plugin} dropped it (${reason}), but the bridge was no longer waiting for it`,
        ids: { request: requestId },
        data: { reason },
      });
      return;
    }
    this.#emit({
      level: "warn",
      kind: "request.refused",
      msg: `the session refused the request ${this.#sinceHandover(record)}: ${reason}`,
      ids: { request: requestId },
      data: { reason, sinceHandoverMs: this.#msSinceHandover(record) },
    });
    this.#undeliver(requestId, {
      reason: "refused",
      why: `the session's ${this.#phrases.terminology.plugin} refused it`,
      withdraw: false,
      tell: `The request never started: the session refused it (${reportedText(reason, MAX_REFUSAL_REASON_CHARS)}). Tell ${this.#user().name} and offer to try again.`,
    });
  }

  #onWindowLapsed(requestId: string, windowMs: number): void {
    const record = this.#inFlight(requestId);
    if (record === null || record.state === "taken-up") return;
    const agent = this.#deps.agent();
    const attemptElapsedMs = (): number => this.#now() - this.#attemptStartedAt(record);
    const sinceHandover = (): string => this.#sinceHandover(record);
    const busySilenceMs = (): number | null => this.#sessionBusy ? this.#now() - this.#lastSessionActivityAt : null;
    const result = (agent?.deliveryPolicy ?? this.#deps.unboundDelivery).onConfirmLapsed(requestId, {
      windowMs,
      get attemptElapsedMs() { return attemptElapsedMs(); },
      get sinceHandover() { return sinceHandover(); },
      get busySilenceMs() { return busySilenceMs(); },
      ...(this.#deps.busySilenceMs === undefined ? {} : { busyLimitMs: this.#deps.busySilenceMs }),
    });
    switch (result.kind) {
      case "leave-queued":
        return;
      case "extend": {
        this.#emit({ level: "info", kind: "request.confirm-extended", msg: result.why, ids: { request: requestId }, data: { sinceHandoverMs: this.#msSinceHandover(record), windowMs: result.windowMs } });
        this.#armWindow(requestId, result.refreshWindow === true ? undefined : result.windowMs);
        return;
      }
      case "stopped-following": {
        if (!this.#ledger.stopFollowing(requestId)) return;
        agent?.stopFollowing(requestId);
        const sinceHandoverMs = this.#msSinceHandover(record);
        this.#emit({ level: "warn", kind: "request.stopped-following", msg: result.why, ids: { request: requestId }, data: { reason: result.reason, turn: null, sinceHandoverMs }, durMs: sinceHandoverMs });
        this.#voiceAbout(requestId, "commentary", this.#neverStartedNote());
        this.#outlivedCall.delete(requestId);
        return;
      }
      case "undelivered":
        if (result.presumedIdleMs !== undefined) {
          const silentMs = result.presumedIdleMs;
          this.#emit({ level: "warn", kind: "session.presumed-idle", msg: `session silent for ${String(silentMs)} ms while counted busy; treating it as idle`, ids: { request: requestId }, data: { silentMs } });
          this.#sessionBusy = false;
          this.#closeTurn(null);
        }
        this.#undeliver(requestId, { reason: result.reason, why: result.why, withdraw: result.withdraw, tell: this.#phrases.idleTimeout(this.#user().name) });
        return;
    }
  }

  #onToolUsed(summary: string): void {
    const target = this.#attributionTarget();
    if (target === null) return;
    this.#emit({
      level: "info",
      kind: "request.tool-used",
      msg: `${this.#phrases.terminology.name} ${summary}`,
      ids: { request: target.id },
      data: { summary },
    });
    const now = this.#now();
    const throttle = this.#deps.toolProgressThrottleMs ?? DEFAULT_TOOL_THROTTLE_MS;
    if (now - this.#lastToolThinkingAt < throttle) return;
    this.#lastToolThinkingAt = now;
    this.#voiceAbout(target.id, "thinking", progressNote(summary, this.#user().name, this.#phrases.terminology));
  }

  /**
   * the agent asked for `text` to be spoken; returns what became of it ({@link SayDisposition}).
   * Text holding a trigger phrase or the pending codeword is refused. While a permission waits
   * for the user's answer the reply is held, and `settled` is told how it ends (handed to the
   * voice model or dropped); it is not called for a reply that is not held.
   */
  acceptSay(text: string, settled?: (fate: HeldSayFate) => void, reportUnconfirmed?: () => void): SayDisposition {
    if (this.#isClosed()) return "no-live-call";
    this.#lastSessionActivityAt = this.#now();
    if (containsTriggerPhrase(text, this.#pending?.codeword ?? null)) {
      this.#sayRefused(text, "contains-trigger-phrase");
      return "contains-trigger-phrase";
    }
    // Only the latest reply is offered after a drop; this one is newer.
    this.#newerReplySent();
    const pending = this.#pending;
    if (pending !== null) {
      // A newer reply for its request makes an older one out of date, whether pending or held,
      // unless the model has begun it: that one is still being said, or was cut and is due again.
      const target = this.#attributionTarget()?.id ?? null;
      this.#replies.supersedeUnbegun(target);
      this.#supersedeHeldReoffers(target);
      if (this.#heldSays.length >= MAX_HELD_SAYS) {
        this.#sayRefused(text, "hold-full");
        return "hold-full";
      }
      this.#heldSays.push({
        text,
        requestId: target,
        askedWith: target === null ? "" : (this.#requestWords.get(target) ?? ""),
        heldAt: this.#now(),
        settled,
        ...optional({ reportUnconfirmed }),
      });
      this.#emit({
        level: "info",
        kind: "request.say-held",
        msg: `say held until the permission question is settled (${String(this.#heldSays.length)} waiting)`,
        ids: { permission: pending.requestId, ...this.#requestIds(pending.delegationId) },
        data: { chars: text.length, held: this.#heldSays.length },
      });
      return "held-for-permission";
    }
    return this.#speak(text, undefined, reportUnconfirmed) ? "sent" : "no-live-call";
  }

  /**
   * Speaks a shell reply the bridge held because its call refused it, attributed to `requestId`
   * even after that request's turn ended and another began. The caller decides that this call is
   * the one the request came from. False when the voice transport refused it again, or when a
   * permission question is waiting (a reply beside it could steer the answer): it stays held.
   * Otherwise the append's id (null when the transport gave none) and the user's words of the
   * request, with which a stopping bridge recognises speech of the reply for itself.
   */
  speakHeldShellReply(requestId: string, text: string, reportUnconfirmed?: () => void): { readonly appendId: string | null; readonly askedWith: string } | false {
    if (this.#isClosed() || this.#pending !== null) return false;
    this.#lastSessionActivityAt = this.#now();
    this.#newerReplySent();
    if (!this.#speak(text, { requestId }, reportUnconfirmed)) return false;
    return { appendId: this.#latestReplyAppendId, askedWith: this.#requestWords.get(requestId) ?? "" };
  }

  /** Records a reply refused unspoken; its words are not logged. */
  #sayRefused(text: string, reason: "contains-trigger-phrase" | "hold-full"): void {
    this.#emit({
      level: "warn",
      kind: "request.say-refused",
      msg: reason === "hold-full" ? `say refused: ${String(MAX_HELD_SAYS)} replies already wait behind the permission question` : "say refused: its text contains a trigger phrase",
      ids: this.#requestIds(),
      data: { chars: text.length, reason },
    });
  }

  /**
   * Plays what was held behind a settled permission: unheard replies due again first, as they are
   * older, then the agent's replies in order.
   */
  #playHeldSays(): void {
    for (const held of this.#heldReoffers.splice(0)) this.#reoffer(held.reply, held.reason);
    for (const held of this.#heldSays.splice(0)) {
      if (this.#speak(held.text, { requestId: held.requestId, askedWith: held.askedWith }, held.reportUnconfirmed)) {
        held.settled?.({ kind: "sent" });
      } else {
        this.#sayDropped(held, "no-live-call");
      }
    }
  }

  /**
   * Drops the held replies unspoken, because `reason` left nobody they were meant for. A held
   * re-offer ends unheard when the call ends (and may be kept, if the call dropped); at a re-bind
   * it is forgotten, like every reply followed for the previous session. A held reply that a
   * dropped call ends is dropped from the hold and kept for the next call, in the same slot as a
   * reply the call left unheard; at a requested close or a re-bind nothing is kept.
   */
  #dropHeldSays(reason: "call-ended" | "re-bound"): void {
    for (const { reply } of this.#heldReoffers.splice(0)) {
      if (reason === "call-ended") this.#replyEndedWithCall(reply);
      else this.#replyUnheard(reply, reason);
    }
    for (const held of this.#heldSays.splice(0)) {
      // A reply held when a call dropped is left unheard like one the model never began: the
      // same kept-reply slot and release rules apply, and its fate waits for that decision. A
      // requested close or a re-bind keeps nothing.
      if (reason === "call-ended" && this.#endedByDrop !== null) {
        const reply = heldSayAsReply(held);
        this.#endedByDrop.push(reply);
        this.#heldEndedByDrop.set(reply, held);
      } else {
        this.#sayDropped(held, reason);
      }
    }
  }

  /**
   * A newer reply for `requestId` makes its held re-offer out of date: it is not offered. A cut
   * reply's re-offer is kept: the newer reply follows it, it does not replace it.
   */
  #supersedeHeldReoffers(requestId: string | null): void {
    if (requestId === null) return;
    const outdated = this.#heldReoffers.filter((h) => h.reply.requestId === requestId && h.reason !== "cut");
    this.#heldReoffers = this.#heldReoffers.filter((h) => !outdated.includes(h));
    for (const { reply } of outdated) this.#replySuperseded(reply);
  }

  #sayDropped(held: HeldSay, reason: "call-ended" | "re-bound" | "no-live-call"): void {
    this.#emit({
      level: "warn",
      kind: "request.say-dropped",
      msg: `held say dropped unspoken: ${reason === "call-ended" ? "the call ended" : reason === "re-bound" ? "the bridge was re-bound" : "no live call took it"}`,
      ids: this.#requestIds(held.requestId),
      data: { chars: held.text.length, reason },
    });
    held.settled?.({ kind: "dropped", reason });
  }

  /**
   * Hands the agent's reply to the current voice session, returning whether it accepted the text.
   * A refusal records no spoken summary; it is never queued for a later call. By default the
   * words belong to the current turn's most recently taken-up request; a reply released from a
   * hold (a permission hold, or a shell reply the call refused) instead supplies the request id,
   * and for a permission hold the original request words captured when it was held. The reply
   * reaches the voice keyed to that request, but does not answer it: only the turn's end does.
   * With no such request the words are spoken unattributed; while a request still waits to be
   * taken up they are an earlier turn's, neither proof it arrived nor its answer.
   *
   * A reply written while a newer spoken request waits for the turn to end is out of date by the
   * time it is heard: it goes to the voice model framed with what the user said since, so the
   * model says only what still applies. Every reply is then followed until it is visibly spoken
   * (`core/reply-tracker.ts`).
   */
  #speak(text: string, held?: { readonly requestId: string | null; readonly askedWith?: string }, reportUnconfirmed?: () => void): boolean {
    const current = this.#attributionTarget();
    const requestId: string | null = held === undefined ? (current?.id ?? null) : held.requestId;
    const askedWith: string = held?.askedWith ?? (requestId === null ? "" : (this.#requestWords.get(requestId) ?? ""));
    // Only requests spoken in the call now up: an ended call's words never reach the next one.
    const newer = requestId === null ? [] : this.#waiting().filter((r) => !this.#outlivedCall.has(r.id));
    const stale = newer.length > 0;
    const saidSince = newer.map((r) => this.#requestWords.get(r.id) ?? "").join(" ");
    const agent = this.#phrases.name;
    const content = stale ? staleReplyCommentary(text, saidSince, this.#user(), agent) : text;
    // Before the reply goes, the older reply for this request is settled by it: replaced if the
    // model never began it or is saying it now, voiced if it began and stopped. That holds even
    // when the voice then refuses this reply. A cut reply's re-offer is left pending.
    this.#checkBufferedReplyContradiction();
    this.#replies.supersede(requestId);
    const append: { id: string | null } = { id: null };
    if (!this.#voice({ kind: "commentary", delegationId: this.#keyFor(requestId), content }, "say", (id) => {
      append.id = id;
    })) return false;
    this.#supersedeHeldReoffers(requestId);
    this.#latestReplyAppendId = append.id;
    if (this.#voicePaused) this.#noteWaiting(append.id ?? undefined, "reply");
    this.#replies.offer({
      requestId,
      text,
      reoffer: false,
      agent,
      staleSince: stale ? saidSince : null,
      askedWith,
      quotedSince: "",
      ...optional({ reportUnconfirmed }),
      ...(append.id === null ? {} : { originalAppendId: append.id }),
    }, { clientEventId: append.id });
    if (requestId !== null) {
      this.#earlyOutcomeWords.end(requestId);
      // A held reply can reach the voice after its own turn ended.
      if (this.#openTurn !== null && this.#inFlight(requestId)?.turn === this.#openTurn) {
        this.#saidInTurn = true;
      }
    }
    const waiting = requestId === null ? this.#waiting()[0] : undefined;
    const earlierTurn = waiting !== undefined;
    this.#emit({
      level: "info",
      kind: "request.said",
      msg: earlierTurn
        ? `say from an earlier turn, before the request entered${this.#quote(text, 80, ":")}`
        : `say${this.#quote(text, 80)}`,
      ids: requestId !== null ? { request: requestId } : waiting !== undefined ? { request: waiting.id } : {},
      data: { chars: text.length, earlierTurn },
    });
    if (stale && requestId !== null) {
      this.#emit({
        level: "debug",
        kind: "request.reply-stale",
        msg: `the reply was written before the session saw ${String(newer.length)} newer spoken request${newer.length === 1 ? "" : "s"}; sent framed with what the user said since`,
        ids: { request: requestId },
        data: { newerWaiting: newer.length },
      });
    }
    if (this.#recapActive && this.#sessionReachable && (this.#openTurn === null || this.#recapTurn)) {
      this.#recapSays.push(redact(maskReplyTokens(text)));
      if (this.#recapSays.length > WORK_BRIEF_REPORTS) this.#recapSays.shift();
      this.#workQuestion = possibleQuestion(text);
    }
    this.#spokenSays.push(text);
    if (this.#spokenSays.length > REMEMBERED_SAYS) this.#spokenSays.shift();
    this.#deps.ui({ kind: "log", level: "info", message: `say: ${text}` });
    return true;
  }

  /**
   * What became of a reply. Voiced or superseded by a newer reply for its request: recorded.
   * Unheard while the call is up: offered once more, framed as it was (as possibly out of date, or
   * with what the user said since), and held like any reply while a permission waits. A re-offer
   * unheard too, or a reply the call ended on, is recorded unheard. One whose append was refused
   * is offered once more in the same way, except a cued one, which is reported at once. Cued notes
   * and refused replies also receive a visible disposition; one a dropped call ended on may be
   * offered on the next call ({@link #keepLeftByDrop}).
   */
  #onReplyVerdict(verdict: ReplyVerdict, transcriptMatched: boolean): void {
    const { reply } = verdict;
    // A waiting permission question may go once no reply is left to be heard.
    if (this.#questionWait !== null) this.#armQuestionPause();
    if (verdict.kind === "voiced") {
      this.#finishStandbyNote(reply.originalAppendId, transcriptMatched ? "voiced" : "not-heard", reply);
      this.#voicedReplyAudioUntil = this.#audioUntil;
      this.#emit({
        level: "debug",
        kind: "request.reply-voiced",
        msg: `the voice model spoke the reply ${String(verdict.afterMs)} ms after it was ${reply.reoffer ? "offered again" : "sent"}`,
        ids: optional({ request: reply.requestId }, true),
        data: { afterMs: verdict.afterMs, reoffer: reply.reoffer },
      });
      return;
    }
    if (verdict.kind === "superseded") {
      this.#replySuperseded(reply);
      return;
    }
    if (verdict.kind === "cut-by-user") {
      // The user chose to stop hearing it, so only a cued note needs its disposition.
      this.#finishStandbyNote(reply.originalAppendId, "not-heard", reply);
      this.#emit({
        level: "debug",
        kind: "request.reply-cut-by-user",
        msg: "the user spoke over the reply before its end; it is not offered again",
        ids: optional({ request: reply.requestId }, true),
        data: { reoffer: reply.reoffer },
      });
      return;
    }
    if (verdict.why === "call-ended") {
      this.#replyEndedWithCall(reply);
      return;
    }
    if (verdict.why === "append-rejected") {
      const refused = { ...reply, rejectionCode: verdict.code };
      const cued = this.#isCued(reply);
      if (cued && !reply.reoffer && reply.originalAppendId === this.#latestReplyAppendId) {
        this.#rejectedStandbyReply = { ...refused, failureReported: true };
      }
      if (cued || reply.reoffer) this.#replyUnheard(refused, verdict.why);
      else this.#reofferWhenFree(refused, "refused");
      return;
    }
    if (reply.reoffer) {
      this.#replyUnheard(reply, verdict.why);
      return;
    }
    this.#reofferWhenFree(reply, verdict.why === "cut" ? "cut" : "unheard");
  }

  /** Offers `reply` again now, or once the pending permission is settled. */
  #reofferWhenFree(reply: TrackedReply, reason: ReofferReason): void {
    if (this.#pending !== null) {
      this.#heldReoffers.push({ reply, reason });
      return;
    }
    this.#reoffer(reply, reason);
  }

  /** A reply the call ended on unheard: recorded, and noted for keeping when the call dropped. */
  #replyEndedWithCall(reply: TrackedReply): void {
    // Ending the call reports a cued reply, so the next call's offer of it must not do so again.
    const reported = this.#isCued(reply);
    this.#replyUnheard(reply, "call-ended");
    this.#endedByDrop?.push(reported ? { ...reply, failureReported: true } : reply);
  }

  /**
   * Offers an unheard reply a second and last time, whole, framed as it was first sent; one the
   * model began and was cut off in (`cut`) is framed as heard only in part, and one the previous
   * call's drop left unheard (`dropped`) as answering the request it names, possibly out of date.
   * One the provider refused (`refused`) never reached the model, so nothing is said of an earlier
   * offer: it goes as a first offer would, plain, or as possibly out of date when the user has
   * spoken since it was written.
   */
  #reoffer(reply: TrackedReply, reason: ReofferReason): void {
    const cut = reason === "cut";
    const afterDrop = reason === "dropped";
    const ids = optional({ request: reply.requestId }, true);
    const sinceTurns = this.#assembler
      .turns()
      .filter((t) => t.startMs >= reply.offeredAt)
      .map((t) => t.text);
    const stale = reply.staleSince !== null;
    // What the user said that the reply may not account for: before it was written, when stale.
    const saidSince = reply.staleSince !== null ? staleQuote(reply.staleSince, sinceTurns) : sinceTurns.join(" ");
    // A cut reply is told as cut even when stale: as stale alone, the model takes it as said.
    const content = afterDrop
      ? droppedReplyCommentary(reply.text, reply.askedWith, saidSince, this.#user(), reply.agent)
      : cut
      ? cutReplyCommentary(reply.text, saidSince, this.#user(), reply.agent)
      : reason === "refused" && !stale && saidSince === ""
      ? reply.text
      : stale || reason === "refused"
        ? staleReplyCommentary(reply.text, saidSince, this.#user(), reply.agent)
        : reofferedReplyCommentary(reply.text, saidSince, this.#user(), reply.agent);
    const append: { id: string | null } = { id: null };
    if (!this.#voice({ kind: "commentary", delegationId: this.#keyFor(reply.requestId), content }, "reply-reoffer", (id) => {
      append.id = id;
    })) {
      this.#replyUnheard(reply, "quiet");
      if (afterDrop) this.#emitReleased(reply, "voice-refused");
      return;
    }
    // The frame quotes what the user said since the first offer; the model may say it back.
    const original = afterDrop ? append.id : (reply.originalAppendId ?? append.id);
    if (this.#voicePaused) this.#noteWaiting(original ?? undefined, "reply");
    this.#replies.offer({
      ...reply, reoffer: true, quotedSince: sinceTurns.join(" "), replacesRefusedOffer: reason === "refused",
      firstOfferedAt: firstOffered(reply),
      ...(original === null ? {} : { originalAppendId: original }),
    }, { cut, clientEventId: append.id });
    this.#emit({
      level: "debug",
      kind: "request.reply-reoffered",
      msg: afterDrop
        ? "the previous call dropped before the reply was spoken; offered it on this call, framed as left by the drop"
        : reason === "refused"
        ? "GPT-Live rejected the reply append; offered it again as a first offer"
        : `${cut ? "only the start of the reply was spoken" : "nothing like the reply was spoken"}; offered it again, framed ${cut ? "as cut off" : stale ? "as possibly out of date" : "with what the user said since"}`,
      ids,
      data: { stale, cut, afterDrop, ...(reason === "refused" ? optional({ rejectionCode: reply.rejectionCode }) : {}) },
    });
  }

  /** Records that a reply ended unheard, and tells its caller when the reply calls for it. */
  #replyUnheard(reply: TrackedReply, why: "quiet" | "cut" | "call-ended" | "re-bound" | "append-rejected"): void {
    // The end of the call or the binding reports only cued notes.
    if (why === "re-bound") this.#finishStandbyNote(reply.originalAppendId, "not-heard");
    else if (why === "call-ended") this.#finishStandbyNote(reply.originalAppendId, "not-heard", reply.failureReported === true ? undefined : reply);
    else this.#reportNotHeard(reply, why === "append-rejected" ? why : "not-heard");
    this.#emit({
      level: "debug",
      kind: "request.reply-unheard",
      msg: why === "append-rejected" ? "GPT-Live rejected the reply append" : why === "re-bound" ? "the binding changed before the reply was confirmed spoken" : why === "call-ended" ? "the call ended before the reply was spoken" : `the reply was ${why === "cut" ? "cut off before its end" : "never spoken"}${reply.reoffer ? ", even when offered again" : ""}`,
      ids: reply.requestId === null ? {} : { request: reply.requestId },
      data: { why, reoffered: reply.reoffer, ...(why === "append-rejected" ? optional({ rejectionCode: reply.rejectionCode }) : {}) },
    });
  }

  /**
   * Tells the caller, once, that a reply ended unheard in the call that is up: through its cue when
   * it has one, else only when the provider refused an append of it. One merely never spoken is
   * recorded, not reported.
   */
  #reportNotHeard(reply: TrackedReply, outcome: "append-rejected" | "not-heard"): void {
    if (this.#isCued(reply)) this.#finishStandbyNote(reply.originalAppendId, outcome, reply.failureReported === true ? undefined : reply);
    else if (reply.rejectionCode !== undefined && reply.failureReported !== true) this.#deps.onRefusedReplyUnheard?.(reply, outcome);
  }

  #replySuperseded(reply: TrackedReply): void {
    this.#reportNotHeard(reply, "not-heard");
    this.#emit({
      level: "debug",
      kind: "request.reply-superseded",
      msg: "a newer reply for the request was sent before this one was spoken; it is not offered again",
      ids: optional({ request: reply.requestId }, true),
      data: { reoffer: reply.reoffer },
    });
  }

  /**
   * The turn ended. It answers every request it took up; a request still waiting was queued
   * behind it and may enter next, so its window starts afresh.
   */
  #onStop(lastAssistantMessage: string): void {
    this.#sessionBusy = false;
    const answered = this.#closeTurn(lastAssistantMessage);
    const waiting = this.#waiting();
    for (const record of waiting) {
      this.#emit({
        level: "info",
        kind: "request.queued-behind-turn",
        msg: "a turn ended before the request entered; waiting for it to enter next",
        ids: { request: record.id },
        data: {},
      });
      this.#armWindow(record.id);
    }
    const emptyTurn = this.#phrases.emptyTurn;
    if (answered === 0 && waiting.length === 0 && emptyTurn !== null) {
      this.#emit({ level: "info", kind: "session.turn-ended", msg: emptyTurn, data: {} });
    }
  }

  #onPermissionRequest(event: Extract<AgentEvent, { kind: "permission.requested" }>): void {
    if (this.#pending !== null) {
      this.#answerPermission(event.id, { behavior: "passthrough" });
      this.#emit({
        level: "warn",
        kind: "permission.fell-through",
        msg: `another request is pending; falling through to ${this.#phrases.terminology.workspace}`,
        ids: { permission: event.id, ...this.#requestIds() },
        data: { reason: "another-pending" },
      });
      return;
    }
    const delegationId = this.requestInScope();
    // A reply being spoken finishes first: the model drops it to ask a question sent mid-speech.
    const waitToAsk = !this.#voicePaused && this.#speakingReply();
    if (!waitToAsk && !this.#announcePermission(event.id, event.description, delegationId)) {
      const paused = this.#voicePaused;
      // Without an audible question, leave the decision with the terminal dialog.
      this.#terminalPermission = true;
      this.#answerPermission(event.id, { behavior: "passthrough" });
      this.#emit({
        level: "info",
        kind: "permission.fell-through",
        msg: `${paused ? "voice in standby" : "no voice session"}; falling through to ${this.#phrases.terminology.workspace}`,
        ids: { permission: event.id, ...this.#requestIds(delegationId) },
        data: { reason: paused ? "voice-standby" : "no-voice" },
      });
      if (paused) {
        this.#lastPermissionHandledAt = this.#now();
        this.#permissionInTerminalNotice(delegationId);
      }
      return;
    }
    const codeword = this.#codewordFor(announcedTexts(event.toolName, event.description, this.#userName));
    this.#usedCodewords.add(codeword);
    const holdMs = this.#deps.permissionHoldMs ?? DEFAULT_PERMISSION_HOLD_MS;
    // On expiry the agent's own hold (the hook response's timeout) answers it; the router only
    // stops offering the phrases.
    const cancelTimer = this.#setTimer(() => {
      const held = this.#pending;
      if (held?.requestId !== event.id) return;
      this.#pending = null;
      this.#cancelQuestionWait();
      this.#statusChanged();
      this.#emit({
        level: "info",
        kind: "permission.expired",
        msg: `no voice verdict within ${String(holdMs)} ms; the ${this.#phrases.terminology.workspace} prompt takes over`,
        ids: { permission: event.id, ...this.#requestIds(held.delegationId) },
        data: { holdMs },
      });
      this.#terminalPermission = true;
      if (held.asked) this.#permissionNowInTerminal(held.delegationId);
      this.#playHeldSays();
    }, holdMs);
    this.#pending = {
      requestId: event.id,
      toolName: event.toolName,
      description: event.description,
      codeword,
      asked: !waitToAsk,
      speechMark: this.#callSpeech.length,
      speechFloorMs: this.#now() - UNHEARD_TRIGGER_GRACE_MS,
      outputBeforeQuestionMs: this.#wakeExchange === null ? null : this.#lastOutputEndMs,
      questionAudioStartMs: null,
      delegationId,
      cancelTimer: () => {
        cancelTimer();
        this.#cancelQuestionWait();
      },
    };
    this.#lastPermissionHandledAt = this.#now();
    this.#statusChanged();
    this.#emit({
      level: "info",
      kind: "permission.held",
      msg: `${this.#phrases.terminology.name} wants to ${event.description}; asking by voice for up to ${String(holdMs)} ms`,
      ids: { permission: event.id, ...this.#requestIds(delegationId) },
      data: { tool: event.toolName, holdMs },
    });
    if (waitToAsk) {
      this.#waitToAsk(event.id, delegationId);
      return;
    }
    // Sent at once, the question still cuts into a reply the model began and paused in; that reply
    // is judged now, as after a wait.
    this.#checkBufferedReplyContradiction();
    this.#replies.floorTaken();
    this.#sendPermissionQuestion(this.#pending);
  }

  /**
   * A fresh codeword for a permission whose question carries `texts` (its action, its tool name,
   * the user's name): one not given out before in this call, not one the voice model has been
   * shown in this call ({@link #seenCodewords}), and one none of those texts holds. Should the
   * avoided codewords cover the whole list, the picker gives any codeword again rather than none,
   * and the exit's naming of the pending verdict phrases is then what keeps text sent from now on
   * from settling it. The
   * announcement goes out before the codeword is picked and the question with it, so a codeword the
   * action already held would let the model, reading the action aloud, say the verdict phrase.
   */
  #codewordFor(texts: readonly string[]): string {
    const pick = this.#deps.pickCodeword ?? pickCodeword;
    const avoid = new Set([...this.#usedCodewords, ...this.#seenCodewords]);
    let codeword = pick(avoid);
    for (let tries = 1; tries < MAX_CODEWORD_PICKS && texts.some((text) => containsCodeword(text, codeword)); tries++) {
      avoid.add(codeword);
      codeword = pick(avoid);
    }
    return codeword;
  }

  /** A question that cannot be asked now cannot establish the speech window for a voice verdict. */
  #announcePermission(permissionId: string, description: string, delegationId: string | null): boolean {
    const content = `${this.#phrases.terminology.name} wants to ${reportedText(description, MAX_ACTION_DESCRIPTION_CHARS)}. Ask ${this.#user().name} whether to allow it.`;
    if (this.#voicePaused) {
      this.#emit({
        level: "warn",
        kind: "voice.append-while-paused",
        msg: "permission question cannot be asked in standby; the terminal can take the decision",
        ids: { permission: permissionId, ...this.#requestIds(delegationId) },
        data: { purpose: "permission-question", chars: content.length, sent: false },
      });
      return false;
    }
    return this.#voice({ kind: "commentary", delegationId: this.#keyFor(delegationId), content }, "permission-question")
      && !this.#voicePaused;
  }

  /** The instructions that put the pending permission's question and its answer phrases. */
  #sendPermissionQuestion(pending: PendingPermission): void {
    // The question carries the tool's own text; the phrases that answer it travel apart from it.
    this.#voice({
      kind: "instructions",
      delegationId: this.#keyFor(pending.delegationId),
      content: permissionQuestionInstructions(pending.toolName, pending.description),
    });
    this.#voice({
      kind: "instructions",
      delegationId: this.#keyFor(pending.delegationId),
      content: permissionPhraseInstructions(pending.codeword),
    });
  }

  /**
   * Whether the voice model is speaking one of the agent's replies: words from it within the reply
   * pause while a reply is still being followed, or the audio of a reply just heard still playing
   * (it runs past the arrival of its words). A permission question sent now would cut it off.
   */
  #speakingReply(): boolean {
    const now = this.#now();
    if (now < this.#voicedReplyAudioUntil) return true;
    if (this.#replies.pending().length === 0) return false;
    return now - Math.max(this.#lastOutputAt, this.#audioUntil) < (this.#deps.replyPauseMs ?? DEFAULT_REPLY_PAUSE_MS);
  }

  /**
   * Holds the pending permission's question until the reply being spoken is over: no reply is left
   * to be heard and the model has gone quiet, or it has paused for the reply pause, or the cap ran
   * out. The terminal dialog shows meanwhile.
   */
  #waitToAsk(permissionId: string, delegationId: string | null): void {
    const maxWaitMs = this.#deps.permissionQuestionWaitMs ?? DEFAULT_PERMISSION_QUESTION_WAIT_MS;
    this.#questionWait = {
      since: this.#now(),
      cancelCap: this.#setTimer(() => {
        this.#askAfterWait(true);
      }, maxWaitMs),
      cancelPause: () => undefined,
    };
    this.#armQuestionPause();
    this.#emit({
      level: "info",
      kind: "permission.question-deferred",
      msg: `the voice model is speaking a reply; the question waits for it to finish (at most ${String(maxWaitMs)} ms)`,
      ids: { permission: permissionId, ...this.#requestIds(delegationId) },
      data: { maxWaitMs },
    });
  }

  /**
   * (Re)arms the end of the wait from the model's latest words: the quiet flush once no reply is
   * left to be heard, the longer reply pause while one is.
   */
  #armQuestionPause(): void {
    const wait = this.#questionWait;
    if (wait === null) return;
    wait.cancelPause();
    const pauseMs =
      this.#replies.pending().length === 0
        ? (this.#deps.quietFlushMs ?? DEFAULT_QUIET_FLUSH_MS)
        : (this.#deps.replyPauseMs ?? DEFAULT_REPLY_PAUSE_MS);
    // From the end of the model's audio so far, when it runs past the fragment's arrival.
    const lastSpeechMs = Math.max(this.#lastOutputAt, this.#audioUntil);
    const dueMs = Math.max(0, lastSpeechMs + pauseMs - this.#now());
    wait.cancelPause = this.#setTimer(() => {
      this.#askAfterWait(false);
    }, dueMs);
  }

  #cancelQuestionWait(): void {
    const wait = this.#questionWait;
    if (wait === null) return;
    this.#questionWait = null;
    wait.cancelCap();
    wait.cancelPause();
  }

  /**
   * The reply is over (or the cap ran out, `capped`): the voice model is sent the question it held
   * back, and only speech from now on can answer it. With no voice session to take it, the
   * permission goes to the terminal, as it would have at once. Standby also leaves the terminal
   * in charge when the question cannot be asked.
   */
  #askAfterWait(capped: boolean): void {
    const wait = this.#questionWait;
    const pending = this.#pending;
    this.#cancelQuestionWait();
    if (wait === null || pending === null || pending.asked) return;
    if (!this.#announcePermission(pending.requestId, pending.description, pending.delegationId)) {
      const released = this.#releasePermissionToTerminal(this.#voicePaused ? "voice was in standby when the question came due" : "no voice session took the question");
      if (released !== null) {
        this.#terminalPermission = true;
      }
      this.#playHeldSays();
      return;
    }
    if (this.#pending !== pending) return;
    const asked: PendingPermission = {
      ...pending,
      asked: true,
      speechMark: this.#callSpeech.length,
      speechFloorMs: this.#now() - UNHEARD_TRIGGER_GRACE_MS,
      outputBeforeQuestionMs: pending.outputBeforeQuestionMs === null && this.#wakeExchange === null ? null : this.#lastOutputEndMs,
      questionAudioStartMs: null,
    };
    this.#pending = asked;
    // The question cuts into the reply it waited for, if the model was still telling it; that
    // reply is judged now, so the user's answer cannot count as speaking over it.
    this.#checkBufferedReplyContradiction();
    this.#replies.floorTaken();
    this.#emit({
      level: "info",
      kind: "permission.question-asked",
      msg: `${capped ? "the reply ran past the wait" : "the reply is over"}; asking the question ${String(this.#now() - wait.since)} ms after the request`,
      ids: { permission: pending.requestId, ...this.#requestIds(pending.delegationId) },
      data: { waitedMs: this.#now() - wait.since, capped },
    });
    this.#sendPermissionQuestion(asked);
  }

  /**
   * Ends voice consent for the named hold. A receiver deadline that returned control to the
   * terminal leaves its prompt relevant to the work brief. Losing the hook connection alone
   * establishes only that voice consent is over.
   */
  #onPermissionWithdrawn(requestId: string, terminalPrompt: boolean): void {
    const pending = this.#pending;
    if (pending?.requestId !== requestId) return;
    pending.cancelTimer();
    this.#pending = null;
    if (terminalPrompt) this.#terminalPermission = true;
    this.#statusChanged();
    this.#emit({
      level: "info",
      kind: "permission.withdrawn",
      msg: `${this.#phrases.terminology.sessionName} stopped waiting for a voice answer`,
      ids: { permission: requestId, ...this.#requestIds(pending.delegationId) },
      data: {},
    });
    if (pending.asked && terminalPrompt) {
      this.#permissionNowInTerminal(pending.delegationId);
    } else if (pending.asked) {
      this.#voice({
        kind: "instructions",
        delegationId: this.#keyFor(pending.delegationId),
        content:
          `${this.#phrases.terminology.sessionName} stopped waiting for a spoken answer to the permission request: it was answered in the ${this.#phrases.terminology.workspace} or is no longer needed. Do not say the approval or denial phrase any more.`,
      });
    }
    this.#playHeldSays();
  }

  /**
   * Answers a held permission with no decision, so the agent's own terminal dialog decides it;
   * returns what was released, or null when nothing was pending. `why` is for the log.
   */
  #releasePermissionToTerminal(why: string): PendingPermission | null {
    const pending = this.#pending;
    if (pending === null) return null;
    pending.cancelTimer();
    this.#answerPermission(pending.requestId, { behavior: "passthrough" });
    this.#pending = null;
    this.#statusChanged();
    this.#emit({
      level: "info",
      kind: "permission.released",
      msg: `released to the ${this.#phrases.terminology.workspace} because ${why}`,
      ids: { permission: pending.requestId, ...this.#requestIds(pending.delegationId) },
      data: { why },
    });
    return pending;
  }

  /** Tells the voice model a permission it was offering is now the terminal's to answer. */
  #permissionNowInTerminal(delegationId: string | null): void {
    this.#voice({
      kind: "instructions",
      delegationId: this.#keyFor(delegationId),
      content: `The permission prompt is now shown in ${this.#phrases.terminology.name}'s ${this.#phrases.terminology.workspace}; ${this.#user().name} can answer it there. Do not say the approval or denial phrase any more.`,
    });
  }

  /**
   * Something the agent wants the user to know. A permission prompt shown in the terminal is
   * announced by voice, unless the permission request itself was just announced; anything else is
   * shown on the surfaces' log.
   */
  #onNotice(category: "permission" | "other", message: string): void {
    if (category === "permission") {
      // The permission request normally announces first; avoid a double announcement.
      if (this.#pending !== null || this.#now() - this.#lastPermissionHandledAt < 2_000) return;
      this.#terminalPermission = true;
      this.#permissionInTerminalNotice(this.requestInScope());
      return;
    }
    this.#logNotice(message);
  }

  /** Points the caller at the permission dialog without asking for a spoken decision. */
  #permissionInTerminalNotice(delegationId: string | null): void {
    this.#voice({
      kind: "commentary",
      delegationId: this.#keyFor(delegationId),
      content: `${this.#phrases.terminology.name} is waiting for a permission answer in the ${this.#phrases.terminology.workspace}.`,
    }, "permission-notice");
  }

  /** Shows an agent notice on the surfaces' log. */
  #logNotice(message: string): void {
    this.#deps.ui({ kind: "log", level: "info", message: `notification: ${truncate(message, 120)}` });
  }

  // ---------------------------------------------------------------- triggers

  /**
   * Where the sentence the splitter just released, held since its fragments arrived, lies on the
   * call's timeline; the splitter then holds nothing.
   */
  #heldSentenceSpan(): SentenceSpan {
    const span = {
      startMs: this.#sentenceStartMs ?? this.#lastOutputFragmentEndMs,
      endMs: this.#lastOutputFragmentEndMs,
    };
    this.#sentenceStartMs = null;
    return span;
  }

  /** Lets a terminated tail veto delivery before a boundary can settle the offered reply. */
  #checkBufferedReplyContradiction(): void {
    const tail = this.#splitter.peekTerminatedStamped();
    if (tail !== null) this.#replies.checkContradiction(tail);
  }

  /**
   * One complete sentence of the voice model's, spoken over `span` on the call's timeline: from
   * the start of its first output fragment to the end of the fragment that held its terminator.
   */
  #handleAssistantSentence(stamped: StampedSentence, span: SentenceSpan): void {
    const sentence = stamped.text;
    const phraseEndMs = span.endMs;
    // The pending permission's codeword is a one-time consent token: it never reaches the log,
    // even inside the sentence that speaks it.
    let said = this.#pending === null ? sentence : maskWords(sentence, this.#pending.codeword, "[codeword]");
    for (const retired of this.#usedCodewords) {
      if (retired === this.#pending?.codeword) continue;
      const late = findTriggerMention(sentence, { codeword: retired })?.trigger;
      if (late?.kind === "approve" || late?.kind === "deny") said = maskWords(said, retired, "[codeword]");
    }
    this.#replies.voiceSaid({ ...stamped, startMs: span.startMs, endMs: span.endMs });
    this.#emit({
      level: "info",
      kind: "voice.said",
      msg: `voice model said${this.#quote(said, 160)}${this.#logTranscript() ? "" : ` (${String(sentence.length)} chars)`}`,
      ids: this.#requestIds(),
      data: this.#logTranscript() ? { text: said } : { chars: sentence.length },
    });
    const pending = this.#pending;
    const mention = findTriggerMention(sentence, pending === null ? null : { codeword: pending.codeword }, stamped.inQuotation);
    if (mention !== null && mention.form !== "stated") {
      const about = mention.trigger.kind === "approve" || mention.trigger.kind === "deny" ? pending?.requestId ?? null : null;
      this.#triggerIgnored(mention.trigger, about, mention.form);
      return;
    }
    const trigger = mention?.trigger ?? null;
    if (trigger === null) {
      if (pending?.asked === true && pending.outputBeforeQuestionMs !== null
        && pending.questionAudioStartMs === null && Number.isFinite(span.startMs)
        && Number.isFinite(phraseEndMs) && phraseEndMs > span.startMs
        && span.startMs >= pending.outputBeforeQuestionMs && SPOKEN_CHARS.test(sentence) && /\?["'”’)]*$/u.test(sentence)) {
        pending.questionAudioStartMs = span.startMs;
      }
      return;
    }
    const permissionId = trigger.kind === "approve" || trigger.kind === "deny" ? pending?.requestId ?? null : null;
    if (permissionId !== null && pending?.asked !== true) return;
    const anchor = this.#speechAnchor();
    const guardWake = permissionId !== null && pending?.outputBeforeQuestionMs != null;
    if (guardWake && (pending.questionAudioStartMs === null || !Number.isFinite(span.startMs)
      || !Number.isFinite(phraseEndMs) || pending.questionAudioStartMs >= span.startMs)) {
      this.#triggerIgnored(trigger, permissionId, "no-question-audio");
      return;
    }
    // The first fragment since the anchor decides, as it does for a transcript that lands late:
    // speech that began before the phrase ended answers it, speech that began after does not.
    const firstHeard = guardWake ? undefined : this.#callSpeech.slice(anchor.mark).find((startMs) => startMs >= anchor.floorMs);
    if (firstHeard !== undefined) {
      if (firstHeard < phraseEndMs) this.#act(trigger);
      else this.#triggerIgnored(trigger, permissionId, "spoke-after");
      return;
    }
    // No user speech since the model could last have been steered: wait briefly for a late
    // transcript, else ignore the phrase. A pending permission stays pending.
    const entry: UnheardTrigger = {
      trigger,
      permissionId,
      phraseEndMs,
      floorMs: anchor.floorMs,
      ...(guardWake ? { checkAtGraceEnd: true } : {}),
      cancel: this.#setTimer(() => {
        this.#unheard = this.#unheard.filter((e) => e !== entry);
        if (guardWake) {
          // Give delayed onset fragments the same grace as other delayed input. Judge the
          // audio-ordered onset only once the grace ends, even if a continuation arrived first.
          if (!this.#stillAnswers(entry)) {
            this.#triggerIgnored(trigger, permissionId, "settled");
            return;
          }
          const turns = this.#assembler.turns();
          const boundary = pending.questionAudioStartMs ?? Number.POSITIVE_INFINITY;
          const speech = this.#callSpeech.slice(anchor.mark).find((startMs) => startMs > boundary
            && turns.some((turn) => turn.startMs > boundary && turn.startMs <= startMs && turn.endMs >= startMs));
          if (speech !== undefined) {
            if (speech < phraseEndMs) this.#act(trigger);
            else this.#triggerIgnored(trigger, permissionId, "spoke-after");
            return;
          }
        }
        this.#triggerIgnored(trigger, permissionId, "no-speech");
      }, UNHEARD_TRIGGER_GRACE_MS),
    };
    this.#unheard.push(entry);
    this.#emit({
      level: "info",
      kind: "voice.trigger-unheard",
      msg: guardWake
        ? `waiting ${String(UNHEARD_TRIGGER_GRACE_MS)} ms for any earlier fragments before judging the ${trigger.kind} trigger after wake`
        : `voice model spoke the ${trigger.kind} trigger with no user speech since it was last steerable; waiting ${String(UNHEARD_TRIGGER_GRACE_MS)} ms for a transcript`,
      ids: this.#triggerIds(permissionId),
      data: { trigger: trigger.kind },
    });
  }

  /**
   * Where speech that can back a trigger phrase begins: after the pending permission's question
   * was put (by arrival, and by audio start less a tolerance), or else anywhere in this call.
   */
  #speechAnchor(): SpeechAnchor {
    const pending = this.#pending;
    return pending === null
      ? { mark: 0, floorMs: Number.NEGATIVE_INFINITY }
      : { mark: pending.speechMark, floorMs: pending.speechFloorMs };
  }

  /**
   * User speech beginning at `speechStartMs` was transcribed: each trigger phrase waiting for it
   * acts if that speech began before the phrase ended, and is ignored if it began after (the user
   * spoke after it, perhaps to object, so it answered nothing they said). Speech from before the
   * phrase's floor leaves it waiting. An approval or denial acts only on the permission it was
   * spoken for, and only while that permission is still the one pending.
   */
  #settleUnheard(speechStartMs: number): void {
    const waiting: UnheardTrigger[] = [];
    for (const entry of this.#unheard) {
      if (entry.checkAtGraceEnd === true || speechStartMs < entry.floorMs) {
        waiting.push(entry);
        continue;
      }
      entry.cancel();
      if (speechStartMs >= entry.phraseEndMs) {
        this.#triggerIgnored(entry.trigger, entry.permissionId, "spoke-after");
      } else if (entry.permissionId !== null && !this.#stillAnswers(entry)) {
        this.#triggerIgnored(entry.trigger, entry.permissionId, "settled");
      } else {
        this.#act(entry.trigger);
      }
    }
    this.#unheard = waiting;
  }

  /**
   * Whether a waiting approval or denial still answers the permission pending now: the one it was
   * spoken for. Its codeword was checked when the phrase was recognised and cannot have changed.
   */
  #stillAnswers(entry: UnheardTrigger): boolean {
    return this.#pending?.requestId === entry.permissionId;
  }

  /** Forgets every trigger phrase waiting for a transcript. */
  #dropUnheard(why: "call-ended" | "re-bound"): void {
    for (const entry of this.#unheard.splice(0)) {
      entry.cancel();
      this.#triggerIgnored(entry.trigger, entry.permissionId, why);
    }
  }

  #triggerIgnored(trigger: Trigger, permissionId: string | null, why: TriggerIgnoredWhy): void {
    const reason = {
      "no-question-audio": "the question audio could not be placed before the verdict",
      "no-speech": "no user speech was transcribed",
      "spoke-after": "the user's next speech began after it",
      settled: "its permission was settled meanwhile",
      quoted: "it was said in quotation marks",
      questioned: "it was said as a question",
      "call-ended": "the call ended",
      "re-bound": "the bridge was re-bound",
    }[why];
    this.#emit({
      level: "warn",
      kind: "voice.trigger-ignored",
      msg: `ignored the ${trigger.kind} trigger: ${reason}`,
      ids: this.#triggerIds(permissionId),
      data: { trigger: trigger.kind, why },
    });
  }

  #triggerIds(permissionId: string | null): CorrelationIds {
    return permissionId === null ? this.#requestIds() : { permission: permissionId, ...this.#requestIds() };
  }

  /** Acts on a trigger phrase the user's speech backs. */
  #act(trigger: Trigger): void {
    this.#emit({
      level: "info",
      kind: "voice.trigger",
      msg: `voice model spoke the ${trigger.kind} trigger`,
      ids: this.#pending === null ? this.#requestIds() : { permission: this.#pending.requestId, ...this.#requestIds() },
      data: { trigger: trigger.kind },
    });
    switch (trigger.kind) {
      case "approve":
        this.#resolvePending({ behavior: "allow" });
        return;
      case "deny":
        this.#resolvePending({ behavior: "deny", message: `${addressee(this.#userName).nameAtStart} declined this action by voice.` });
        return;
      case "stop":
        void this.#stopAgent();
        return;
      case "hangUp":
        this.#scheduleHangUp();
        return;
    }
  }

  /** The current call has accepted a spoken hang-up and still owns its playout. */
  get hangUpScheduled(): boolean {
    return this.#cancelHangUp !== null;
  }

  /**
   * Ends the call once the hang-up phrase has played: after whatever of its audio is still due
   * (bounded by {@link HANG_UP_MAX_SPEECH_WAIT_MS}) plus {@link HANG_UP_PLAYOUT_TAIL_MS}. A
   * repeated phrase while one is scheduled is ignored; the call ending cancels it.
   */
  #scheduleHangUp(): void {
    if (this.#cancelHangUp !== null) return;
    const speechLeftMs = Math.min(
      Math.max(this.#lastOutputEndMs - this.#now(), 0),
      HANG_UP_MAX_SPEECH_WAIT_MS,
    );
    const delayMs = Math.round(speechLeftMs) + HANG_UP_PLAYOUT_TAIL_MS;
    this.#emit({
      level: "info",
      kind: "hangup.scheduled",
      msg: `voice agent said the hang-up phrase; ending the call in ${String(delayMs)} ms`,
      ids: this.#requestIds(),
      data: { delayMs },
    });
    this.#cancelHangUp = this.#setTimer(() => {
      this.#deps.hangUp().catch((err: unknown) => {
        const error = errorMessage(err);
        this.#emit({ level: "warn", kind: "hangup.failed", msg: `hang-up failed: ${error}`, data: { error } });
      });
    }, delayMs);
    this.#deps.onHangUpScheduled?.();
  }

  #resolvePending(decision: PermissionDecision): void {
    const pending = this.#pending;
    if (pending === null) return;
    pending.cancelTimer();
    this.#answerPermission(pending.requestId, decision);
    this.#pending = null;
    this.#statusChanged();
    this.#emit({
      level: "info",
      kind: "permission.resolved",
      msg: `${decision.behavior} by voice`,
      ids: { permission: pending.requestId, ...this.#requestIds(pending.delegationId) },
      data: { behavior: decision.behavior === "allow" ? "allow" : "deny" },
    });
    this.#voice({
      kind: "thinking",
      delegationId: this.#keyFor(pending.delegationId),
      content:
        decision.behavior === "allow"
          ? `Permission granted; ${this.#phrases.terminology.name} is continuing.`
          : `Permission denied; ${this.#phrases.terminology.name} will work around it or stop.`,
    });
    this.#playHeldSays();
  }

  async #stopAgent(): Promise<void> {
    const inScope = this.#activeProjection();
    const delegationId = this.#keyFor(inScope);
    const binding = this.#bindings;
    const agent = this.#deps.agent();
    this.#emit({
      level: "info",
      kind: "interrupt.requested",
      msg: `voice agent said the stop phrase; interrupting ${this.#phrases.terminology.name}`,
      ids: this.#requestIds(inScope),
      data: {},
    });
    let interrupted = false;
    try {
      interrupted = (await agent?.interrupt()) ?? false;
      if (this.#isClosed() || binding !== this.#bindings || agent !== this.#deps.agent()) return;
    } catch (err) {
      if (this.#isClosed() || binding !== this.#bindings || agent !== this.#deps.agent()) return;
      const error = errorMessage(err);
      this.#emit({ level: "warn", kind: "interrupt.failed", msg: `interrupt failed: ${error}`, ids: this.#requestIds(inScope), data: { error } });
    }
    this.#emit({
      level: "info",
      kind: "interrupt.sent",
      msg: interrupted ? `${this.#phrases.terminology.name} was interrupted with Escape` : "no Escape path; queueing a stop message instead",
      ids: this.#requestIds(inScope),
      data: { via: interrupted ? "escape" : "queued-message" },
    });
    if (interrupted) {
      this.#voice({
        kind: "thinking",
        delegationId,
        content: `${this.#phrases.terminology.name} was interrupted and is now idle, waiting for instructions.`,
      });
      // The interrupt is sufficient evidence to end the turn.
      this.#sessionBusy = false;
      this.#closeTurn(null);
      // Take back offers still ours. Sending Escape does not prove the host discarded a
      // claimed prompt, so follow those until an explicit refusal, session loss or their bound.
      const delivery = this.#delivery;
      for (const record of this.#waiting()) {
        const result = delivery.onInterrupted(record.id);
        if (result === null) continue;
        this.#undeliver(record.id, { reason: "stopped", why: `${this.#phrases.terminology.name} was stopped before it took the request up`, withdraw: result.withdraw, tell: null });
      }
      return;
    }
    try {
      if (agent === null) throw new Error(`no ${this.#deps.unboundPhrases.sessionName} session is bound`);
      await agent.postMessage(queuedStopMessage(this.#userName));
      if (this.#isClosed() || binding !== this.#bindings || agent !== this.#deps.agent()) return;
      this.#voice({
        kind: "thinking",
        delegationId,
        content:
          `${this.#phrases.terminology.name} could not be interrupted immediately; a stop message is queued and it will stop at its next tool boundary.`,
      });
    } catch (err) {
      if (this.#isClosed() || binding !== this.#bindings || agent !== this.#deps.agent()) return;
      this.#voice({
        kind: "commentary",
        delegationId,
        content: `Stopping ${this.#phrases.terminology.name} failed: ${reportedText(errorMessage(err), MAX_STOP_ERROR_CHARS)}.`,
      }, "stop-failure");
    }
  }

  // ---------------------------------------------------------------- helpers

  /**
   * Gives the agent's held permission `id` its verdict. Whether a hold was still there to answer
   * changes nothing here: one released by a re-bind or withdrawn meanwhile needs no answer.
   */
  #answerPermission(id: string, decision: PermissionDecision): void {
    this.#deps.agent()?.answerPermission(id, decision);
  }

  /** The user as texts for the voice model name them (quoted, phrases named; see {@link voiceUser}). */
  #user(): Addressee {
    return voiceUser(this.#userName);
  }

  /**
   * Sends an append to the voice model; false (and recorded) when no voice session took it. Every
   * append the router makes leaves through here, so this is where the guarantee that no append
   * spells a stop or hang-up phrase, and no commentary or thinking spells the pending permission's
   * approval or denial phrase, is held for every frame, present or future. The event carries
   * the kind and the request it concerns, and its message quotes the text only for commentary and
   * thinking: instructions are the bridge's own prompts, and a permission's carry its one-time
   * codeword.
   */
  #voice(raw: VoiceCommand, purpose: VoiceAppendPurpose = "request-update", onSent?: (id: string) => void): boolean {
    // The one exit to the voice model, and the backstop for its mask: Claude's text reaches it in
    // several appends (a permission's description, a progress step, a turn's excerpt), each masked
    // where it is cut, since a mask after a cut no longer finds a token the cut ran through.
    const masked = maskReplyTokens(raw.content);
    // And the backstop for trigger-phrase naming: the bridge's own appends never spell the stop or
    // hang-up phrase (only the session instructions do, and they do not pass here), so a phrase
    // still in an append came in with outside text that skipped `reportedText` or
    // `quotedUserWords`. Named here all the same, after every cut, and recorded so the frame that
    // let it through is found.
    const named = nameTriggerPhrases(masked);
    // While a permission is pending, its approval and denial phrases are named here, the one place
    // that knows the codeword when the text goes out: in commentary and thinking only, since the
    // instructions that give the model the phrases must spell them. The bridge's own notes never
    // spell them, so any found came with outside text that held the secret codeword by chance.
    const codeword = raw.kind === "instructions" ? null : (this.#pending?.codeword ?? null);
    const content = codeword === null ? named : nameTriggerPhrases(named, codeword);
    const command: VoiceCommand = { ...raw, content };
    const ids = this.#requestIds(command.delegationId);
    if (named !== masked) {
      this.#emit({
        level: "warn",
        kind: "voice.command.named",
        msg: `an append held a trigger phrase its text had not named; named it at the exit (${command.kind})`,
        ids,
        data: { kind: command.kind },
      });
    }
    if (content !== named) {
      this.#emit({
        level: "info",
        kind: "voice.command.verdict-named",
        msg: `an append held the pending permission's approval or denial phrase; named it at the exit (${command.kind})`,
        ids,
        data: { kind: command.kind },
      });
    }
    const quoted = command.kind === "instructions" ? "" : this.#quote(command.content, 80, ":");
    const data = { kind: command.kind, chars: command.content.length };
    const paused = this.#voicePaused;
    const sent = this.#deps.sendVoice(command);
    if (!sent) {
      this.#emit({ level: "warn", kind: "voice.command.dropped", msg: `voice offline; dropped ${command.kind}${quoted}`, ids, data });
      return false;
    }
    if (typeof sent === "string") {
      onSent?.(sent);
      if (command.kind === "commentary" && !paused) this.#commentaryAtPause.set(sent, { purpose, ids });
    }
    this.#emit({ level: "info", kind: "voice.command.sent", msg: `voice <- ${command.kind}${quoted}`, ids, data: {
      ...data, ...(typeof sent === "string" ? { clientEventId: sent } : {}),
    } });
    if (paused && command.kind === "commentary") {
      if (purpose !== "say" && purpose !== "reply-reoffer") this.#noteWaiting(typeof sent === "string" ? sent : undefined, "commentary");
      this.#emit({
        level: "warn",
        kind: "voice.append-while-paused",
        msg: "commentary sent in standby; speech is needed to wake the voice model",
        ids,
        data: { purpose, chars: data.chars, sent: true },
      });
    }
    this.#noteCodewordsShown(command.content);
    return true;
  }

  /** A retry retains the cue of the original note. */
  #noteWaiting(appendId: string | undefined, kind: "reply" | "commentary"): void {
    if (appendId !== undefined) {
      if (this.#standbyNotes.has(appendId)) return;
      this.#standbyNotes.set(appendId, kind);
    }
    this.#deps.onStandbyNote?.(appendId);
  }

  /** Whether a standby cue still waits for this reply's disposition. */
  #isCued(reply: TrackedReply): boolean {
    return reply.originalAppendId !== undefined && this.#standbyNotes.has(reply.originalAppendId);
  }

  /** Publishes each cued note's disposition once. Acceptance alone leaves it waiting. */
  #finishStandbyNote(appendId: string | undefined, outcome: "voiced" | "append-rejected" | "not-heard", reply?: TrackedReply): void {
    if (appendId !== undefined && this.#standbyNotes.delete(appendId)) this.#deps.onStandbyNoteSettled?.(appendId, outcome, reply);
  }

  /** Records every codeword `text`, just shown to the voice model, holds ({@link #seenCodewords}). */
  #noteCodewordsShown(text: string): void {
    for (const codeword of codewordsHeard(text, CODEWORDS)) this.#seenCodewords.add(codeword);
  }

  /**
   * The id an append concerning request `requestId` is keyed to: the id itself, or null when the
   * request was spoken in a call that has since ended, since the voice session holding it now
   * never delegated it.
   */
  #keyFor(requestId: string | null): string | null {
    return requestId !== null && this.#outlivedCall.has(requestId) ? null : requestId;
  }

  /**
   * Sends the voice model an append about request `requestId` alone (an acknowledgement, progress,
   * a loss, a finished turn). Not sent when the request was spoken in a call that has since ended:
   * it would mean nothing to the voice session now up, or reach no one.
   */
  #voiceAbout(requestId: string, kind: "thinking" | "commentary", content: string): boolean {
    if (this.#outlivedCall.has(requestId)) {
      this.#emit({
        level: "info",
        kind: "voice.command.dropped",
        msg: `the call that delegated the request has ended; dropped ${kind}${this.#quote(content, 80, ":")}`,
        ids: { request: requestId },
        data: { kind, chars: content.length },
      });
      return false;
    }
    return this.#voice({ kind, delegationId: requestId, content });
  }

  /** The `request` id for `requestId` (the legacy request in scope by default), or none. */
  #requestIds(requestId: string | null = this.#activeProjection()): CorrelationIds {
    return optional({ request: requestId }, true);
  }

  #statusChanged(): void {
    this.#deps.onStatusChanged?.();
  }

  #emit<K extends EventKind>(event: Omit<EmitInput<K>, "src">): void {
    this.#deps.emit?.({ ...event, src: "router" });
  }

  #logTranscript(): boolean {
    return this.#deps.logTranscript ?? true;
  }

  /**
   * Spoken text as an event message may show it: ` "<text>"` (cut to `max`, after `lead` when
   * given) while the transcript is logged, and nothing when it is off. Any reply token is masked
   * before the cut, which the event log's redaction, matching whole tokens only, comes too late for.
   */
  #quote(text: string, max: number, lead = ""): string {
    return this.#logTranscript() ? `${lead} "${truncate(maskReplyTokens(text), max)}"` : "";
  }

  /** Read after an await because shutdown can occur while work is suspended. */
  #isClosed(): boolean {
    return this.#closed;
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  #setTimer(fn: () => void, ms: number): () => void {
    if (this.#closed) return () => undefined;
    let active = true;
    const cancelUnderlying = (this.#deps.setTimer ?? defaultSetTimer)(() => {
      if (!active) return;
      active = false;
      this.#timers.delete(cancel);
      cancelUnderlying();
      if (!this.#closed) fn();
    }, ms);
    const cancel = (): void => {
      if (!active) return;
      active = false;
      this.#timers.delete(cancel);
      cancelUnderlying();
    };
    this.#timers.add(cancel);
    return cancel;
  }
}

/** When a reply was first offered: a re-offer is no newer than the reply it repeats. */
function firstOffered(reply: TrackedReply): number {
  return reply.firstOfferedAt ?? reply.offeredAt;
}

/**
 * A reply held behind a permission when its call dropped, as the reply the call left unheard: it
 * was never offered to the voice model, so it has had no offer yet and the next call's offer is
 * its first, and it was written for the request it was attributed to when it was held.
 */
function heldSayAsReply(held: HeldSay): TrackedReply {
  return {
    requestId: held.requestId, text: held.text, reoffer: false, staleSince: null,
    askedWith: held.askedWith, quotedSince: "", offeredAt: held.heldAt,
    ...optional({ reportUnconfirmed: held.reportUnconfirmed }),
  };
}

/**
 * The user's words a stale reply is offered again with: those it was first framed with, then each
 * turn said since that they do not already hold, so words the user repeated are quoted once.
 */
function staleQuote(staleSince: string, sinceTurns: readonly string[]): string {
  const plain = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  let quoted = plain(staleSince);
  const words = [staleSince];
  for (const turn of sinceTurns) {
    const said = plain(turn);
    if (said === "" || ` ${quoted} `.includes(` ${said} `)) continue;
    words.push(turn);
    quoted = `${quoted} ${said}`;
  }
  return words.join(" ").trim();
}

/**
 * `text` with every whole-word, case-insensitive occurrence of each of `words`' words replaced by
 * `mask`, so a codeword's words never show, however the transcript spaced or punctuated them.
 */
function maskWords(text: string, words: string, mask: string): string {
  let masked = text;
  for (const word of words.split(/\s+/u).filter((w) => w !== "")) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    masked = masked.replace(new RegExp(`\\b${escaped}\\b`, "giu"), mask);
  }
  return masked;
}
