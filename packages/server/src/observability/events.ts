/**
 * The bridge's event catalogue: every kind of event the bridge records, each with the type of its
 * `data`, and the shapes an event takes on its way in (`EmitInput`) and once logged
 * (`LoggedEvent`).
 *
 * The catalogue is a TypeScript type so that a misspelled kind, or `data` of the wrong shape, does
 * not compile. A kind is `<noun>.<verb>`, named after the fact it records; once written to a log
 * its meaning never changes, since log readers and reports match on it. `data` holds the facts a
 * reader filters or aggregates on; `msg` is the human sentence the terminal shows.
 *
 * This module holds types only. Writing events is `event-log.ts`'s job; stripping secrets is
 * `redact.ts`'s.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.2, the event log)
 */
import type { CallStandbySavings, MailboxFailureCause, PhoneLinkFailureCause, SayNoticeOutcome } from "@agtvox/contracts";
import type { CallEndedBy, ContextFallbackReason, CorrelationIds, IceConnectionState, PeerConnectionState, RejectReason, SayOutcome, SurfaceRole, VoiceCommand } from "@agtvox/contracts";
import type { HookName } from "./event-types.js";
import type { EarlyOutcomeTerm } from "./early-outcome-words.js";
import type { Trigger } from "../core/triggers.js";
import type { PrivateSocketRefusalReason } from "../private-socket.js";

/** Validated OpenAI identifiers for a rejected session creation. */
export interface OpenAiStartErrorDetail {
  readonly type?: string;
  readonly code?: string;
}

/**
 * Why a trigger phrase the voice model spoke was not acted on: no user speech was transcribed in
 * the grace window, the user's speech began after it, the permission it answered was settled or
 * replaced, or the call ended or the bridge was re-bound while it waited.
 */
export type TriggerIgnoredWhy = "no-question-audio" | "no-speech" | "spoke-after" | "settled" | "quoted" | "questioned" | "call-ended" | "re-bound";

/**
 * Which part of the bridge recorded an event: the observability design's sources, with its `ui`
 * spelled `surface` (the architecture's name for anything that shows the call). `page`, for
 * events shipped from the browser, arrives with that feature.
 */
export type EventSource = "bridge" | "router" | "inbox" | "hooks" | "voice" | "tool" | "surface" | "mailbox" | "cli";

/**
 * How much an event matters to someone reading the log. `debug` marks events too frequent to
 * print (one per tool call, for instance): they go to the file, not the terminal.
 */
export type EventLevel = "debug" | "info" | "warn" | "error";

/** `data` of an event whose kind and ids say everything. */
type NoData = Record<string, never>;

/** Who reported that a spoken request entered the session as a turn. */
export type EntrySource = "hook" | "plugin" | "shell-output";

/**
 * Why a spoken request ended undelivered: the bridge was bound to another session, the session
 * went away, the session stayed idle through the request's confirmation window, no path to the
 * session accepted it, the session's plugin refused it, or Claude was stopped before taking it up.
 */
export type UndeliveredReason = "bridge-stopping" | "shell-session-ended" | "re-bound" | "session-gone" | "idle" | "post-failed" | "refused" | "stopped";

/**
 * Text someone spoke, as the transcript policy allows it into the log: the words in full by
 * default, or only their length in characters when `VOX_LOG_TRANSCRIPT=off`.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.2, "Transcripts")
 */
export type SpokenText = { readonly text: string } | { readonly chars: number };

/**
 * Every event kind the bridge records, mapped to the type of its `data`. Grouped by the noun:
 * the bridge process, HTTP, surfaces (the page), the bound session, spoken requests, the call
 * and the voice model, permissions, interrupts and hang-ups, the inbox, hooks, tools and the
 * mailbox. Durations in `data` are milliseconds; a span the event closes is in `durMs` instead.
 */
export interface EventCatalogue {
  /** A settled speaker turn's audio interval, independent of its words. */
  "utterance.speech-ended": { readonly utterance: string; readonly speaker: "user" | "voice"; readonly startMs: number; readonly endMs: number };
  /** When a turn's transcript became eligible for context delivery. */
  "utterance.settled": { readonly utterance: string; readonly atMs: number };
  /** When the host confirmed the turn's context row was stored unchanged. */
  "utterance.stored": { readonly utterance: string; readonly atMs: number };
  /** When a spoken request containing this turn was delegated. */
  "utterance.delegated": { readonly utterance: string; readonly atMs: number };
  /** When the request was queued and whether earlier work was running or waiting. */
  "utterance.queued": { readonly utterance: string; readonly atMs: number; readonly behindWork: "running" | "queued" | null };
  /** When the full request was needed because context delivery was unavailable. */
  "utterance.fallback": { readonly utterance: string; readonly atMs: number };
  /** When the session began the request containing this turn. */
  "utterance.entered": { readonly utterance: string; readonly atMs: number };
  /** The adapter used the full request because the context-capable plugin was unavailable. */
  "request.context-fallback": { readonly reason: ContextFallbackReason };
  /**
   * One lexical term occurrence in generated output while `ids.request` was in flight before
   * its first attributed say. Request context is not attribution of the speech's subject.
   * No text is logged; negations, quotations and relayed words can match. Receipt order only.
   */
  "voice.early-outcome-word": { readonly term: EarlyOutcomeTerm };
  // ------------------------------------------------------------ bridge process (cli)
  /**
   * The bridge process is serving: its package version, HTTP port, private socket (null on
   * Windows, which has none) and process id.
   */
  "bridge.started": { readonly version: string; readonly port: number; readonly socket: string | null; readonly pid: number };
  /**
   * The bridge would not start: its private socket could not be bound safely (`reason` from
   * `private-socket.ts`); `msg` is what the user is told.
   */
  "bridge.start-refused": {
    readonly reason: PrivateSocketRefusalReason;
  };

  /** The bridge process is shutting down. */
  "bridge.stopped": NoData;
  /** The companion page's address, with the user's name if one was given (not a secret). */
  "bridge.page-url": { readonly url: string };
  /** Which `.env` file filled in the environment; null when none was found. */
  "bridge.env-file": { readonly path: string | null };
  /** Whether remote (phone) links can be minted, and through which bucket; null when off. */
  "bridge.remote-links": { readonly bucket: string | null };
  /** A setting voice needs is absent (named, never its value). */
  "bridge.config-missing": { readonly name: "OPENAI_API_KEY" | "OPENAI_PROJECT_ID" };
  /** `vox probe` is about to post into a session's inbox socket. */
  "probe.posting": { readonly label: string; readonly socket: string };
  /** `vox probe`'s post was taken by the socket; `msg` carries any reply. */
  "probe.posted": { readonly replyBytes: number };

  // ------------------------------------------------------------ HTTP
  /**
   * A request-wide policy refused a request or upgrade. Names the method and path, never any of
   * the body; `msg` quotes the offending header.
   */
  "http.refused": {
    readonly method: string;
    readonly path: string;
    readonly reason: "host" | "origin" | "peer" | "body-too-large";
  };
  /** The bridge threw while handling an agent event; the hook was still answered. */
  "router.event-failed": { readonly event: string; readonly error: string };

  // ------------------------------------------------------------ surfaces (the page)
  /** A surface id gained its first open surface socket (`ids.surface`). */
  "page.socket.opened": NoData;
  /** A surface id lost its last open surface socket; `holdsCall` says whether it holds the call. */
  "page.socket.closed": { readonly holdsCall: boolean };
  /**
   * The page's WebRTC connection to GPT-Live changed state, as the page reports it (`ids.surface`
   * names the page; `ids.call` the call that page holds, and is absent when it holds none, even
   * if another page's call is up). `connection` and `ice` are the browser's own state names. A
   * report identical to the page's previous one is not logged, and neither is any beyond the
   * per-call cap (see `page.peer-reports-limited`).
   */
  "page.peer-state": {
    readonly connection: PeerConnectionState;
    readonly ice: IceConnectionState;
  };
  /**
   * A page's peer reports for one call passed the cap on logged ones; logged once per call, and
   * the reports after it are dropped. `limit` is the cap.
   */
  "page.peer-reports-limited": { readonly limit: number };

  /** Session discovery returned unusable output; only its byte length is retained. */
  "session.list-unusable": { readonly length: number };

  // ------------------------------------------------------------ the bound session
  /**
   * The bridge was bound to a session: its label and interrupt path, and its inbox socket when
   * the bind came from the CLI or `/voice`. A bind a surface commanded (`ids.surface` names it)
   * carries no socket path: that path is resolved on the bridge and stays off the wire.
   */
  "session.bound": { readonly label: string; readonly socketPath?: string; readonly interrupt: string };
  /** A temporary binding was released when its unanswered placement expired. */
  "session.unbound": { readonly label: string };
  /** The bound session's id was unknown and was adopted from its first hook. */
  "session.adopted": NoData;
  /** The first hook from the bound session arrived. */
  "session.first-hook": NoData;
  /** The bound session became reachable again, or stopped being reachable. */
  "session.reachability": { readonly label: string; readonly reachable: boolean };
  /**
   * The bound session is running in a new Claude Code process (a `claude --resume` keeps the
   * session id but opens a new inbox socket), and the bridge now reaches it there. The socket path
   * stays off the event, as it does for a bind a surface commanded.
   */
  "session.relocated": { readonly label: string };
  /** The session submitted a prompt; `spoken` when it was a spoken request (`ids.request`). */
  "session.prompt-submitted": { readonly spoken: boolean };
  /** A turn ended while no spoken request was open. */
  "session.turn-ended": NoData;
  /** The session, counted busy, reported nothing for so long that it is treated as idle. */
  "session.presumed-idle": { readonly silentMs: number };

  // ------------------------------------------------------------ spoken requests
  /** The voice model delegated, but no spoken request text was captured to hand over. */
  "request.no-text": NoData;
  /**
   * The request entered the delivery ledger, before its hand-over. This and the next three record
   * the ledger's transitions; `durMs` is the time since the request was queued.
   */
  "request.queued": NoData;
  /** The hand-over settled and the request waits for the session to take it up. */
  "request.delivered": NoData;
  /** The session took the request up in agent turn `turn` (numbered per bridge run). */
  "request.taken-up": { readonly turn: number };
  /** Turn `turn`, which took the request up, ended: the request is answered. */
  "request.answered": { readonly turn: number };
  /**
   * The request was handed to the session (`durMs`: how long the hand-over took). `chars` is the
   * length of the user's words; `voiceLines` and `voiceChars` count the voice model's lines it
   * carries as context (never their words, which are logged as `voice.said`).
   */
  "request.handed-over": { readonly chars: number; readonly voiceLines: number; readonly voiceChars: number };
  /**
   * The hand-over waited `waitedMs` before the request was cut: for the user's turn to end, when
   * the delegation fell inside it (`waitedFor: "turn-end"`), or for the request's first words,
   * when none had arrived by the delegation (`"words"`). `fragments` of the user's fragments
   * arrived in the wait, the last `lastFragmentMs` after the delegation (null: none); `capped`
   * when the wait's cap, not a quiet window, ended it.
   */
  "request.settled": {
    readonly waitedFor: "turn-end" | "words";
    readonly waitedMs: number;
    readonly fragments: number;
    readonly lastFragmentMs: number | null;
    readonly capped: boolean;
  };
  /**
   * A fragment of the user's speech that starts inside what the request (`ids.request`) was cut
   * from arrived only after the cut, `sinceDelegationMs` after its delegation, so the next request
   * carries its `chars` characters instead. Recorded once per request, for its first such fragment;
   * the user simply talking on after the cut is not late.
   */
  "request.late-speech": { readonly sinceDelegationMs: number; readonly chars: number };
  /**
   * The delegation brought no words of its own: everything it would repeat was claimed by
   * requests still in flight (`repeatsInFlight` of them), so it is a re-delegation of that request
   * and nothing new was handed over.
   */
  "request.repeated": { readonly repeatsInFlight: number };
  /**
   * The bridge was re-bound while the delegation waited for the user's turn to end, so it was
   * never cut or handed over: what it asked was said to the previous binding.
   */
  "request.rebound-before-handover": NoData;
  /**
   * Where the transcript stood when a delegation arrived: its `offsetMs` (`offset_ms`, on the voice
   * session's timeline), and how far the latest user fragment received by then reached past it
   * (`latestEndMinusOffsetMs`; negative when it ended before the offset, null when none had
   * arrived). Timings only, for judging how long a request must wait for the user's last words.
   */
  "request.delegation-timing": { readonly offsetMs: number; readonly latestEndMinusOffsetMs: number | null };
  /**
   * A user fragment arrived `sinceHandoverMs` after the request (`ids.request`) was handed over;
   * it spans `startMinusOffsetMs` to `endMinusOffsetMs` relative to that request's delegation
   * offset. Timings only. Recorded for the first few fragments shortly after each hand-over.
   */
  "request.speech-after-handover": {
    readonly sinceHandoverMs: number;
    readonly startMinusOffsetMs: number;
    readonly endMinusOffsetMs: number;
  };
  /** No path to the session accepted the request. */
  "request.post-failed": { readonly error: string };
  /** The request was held for the bound session's plugin to claim. */
  "request.offered": { readonly waiting: number };
  /** The request was posted to the session's inbox socket, since no plugin is polling. */
  "request.posted": NoData;
  /** The session's plugin is polling for requests (its first poll after a gap). */
  "request.plugin-attached": NoData;
  /** The plugin claimed the request; null when the offer time is unknown. */
  "request.claimed": { readonly waitedMs: number | null };
  /** A request held for the plugin was taken back before any claim. */
  "request.withdrawn": { readonly unclaimedMs: number | null };
  /** The session reported the request entered as a turn. */
  "request.entered": { readonly via: EntrySource; readonly sinceHandoverMs: number };
  /** The session reported a request entered after the bridge had stopped waiting for it. */
  "request.entered-late": { readonly via: EntrySource };
  /** The session's plugin refused the request. */
  "request.refused": { readonly reason: string; readonly sinceHandoverMs: number };
  /** The plugin refused a request after the bridge had stopped waiting for it. */
  "request.refused-late": { readonly reason: string };
  /** A proven unsubmitted claim was offered anew, with a fresh delivery deadline. */
  "request.reoffered": NoData;
  /** Unconfirmed but still queued or mid-turn: another bounded confirmation window is allowed. */
  "request.confirm-extended": { readonly sinceHandoverMs: number; readonly windowMs: number };
  /** A turn ended before the request entered; the request may enter next. */
  "request.queued-behind-turn": NoData;
  /**
   * The request ended undelivered (`reason`); unclaimed offers were withdrawn first, and
   * the voice model was told when one could hear it. `durMs` is the time since the handover.
   */
  "request.undelivered": { readonly reason: UndeliveredReason; readonly sinceHandoverMs: number };
  /**
   * The bridge stopped following a host-owned request after a re-bind or an unstarted claim's
   * delivery bound (`reason`). The host can still run it, so this is not
   * `request.undelivered`. `turn` took it up; null when it was handed over (claimed by the plugin,
   * or posted to the inbox) and waits behind Claude's current work. `durMs` is the time since the
   * handover.
   */
  "request.stopped-following": { readonly reason: "bridge-stopping" | "shell-session-ended" | "re-bound" | "start-timeout"; readonly turn: number | null; readonly sinceHandoverMs: number };
  /** The session went away while the request's turn was running. */
  "request.session-gone": NoData;
  /** The call ended while the request was in flight; it stays tracked, but nothing more about it is spoken. */
  "request.voice-ended": NoData;
  /** Claude used a tool during the request (`summary`, e.g. "read src/a.ts"). */
  "request.tool-used": { readonly summary: string };
  /**
   * Claude called `say`, attributed to the current turn's most recently taken-up request;
   * `earlierTurn` when no request is in scope but one waits, so the words are an earlier turn's.
   */
  "request.said": { readonly chars: number; readonly earlierTurn: boolean };
  /** Claude's reply was held because a permission waits for the user's answer; `held` replies now wait. */
  "request.say-held": { readonly chars: number; readonly held: number };
  /** Claude's reply was refused unspoken: its text holds a trigger phrase, or the hold is full. */
  "request.say-refused": { readonly chars: number; readonly reason: "contains-trigger-phrase" | "hold-full" };
  /** A held reply was dropped unspoken: the call ended, the bridge was re-bound, or no live call took it. */
  "request.say-dropped": { readonly chars: number; readonly reason: "call-ended" | "re-bound" | "no-live-call" };
  /**
   * Claude's reply for the request was written while `newerWaiting` newer spoken requests waited
   * for its turn to end, so it went to the voice model framed as possibly out of date.
   */
  "request.reply-stale": { readonly newerWaiting: number };
  /** The voice model spoke the reply `afterMs` after it was sent (`reoffer`: after its re-offer). */
  "request.reply-voiced": { readonly afterMs: number; readonly reoffer: boolean };
  /**
   * Nothing like the reply was spoken, or only its start (`cut`), by the time the conversation went
   * quiet; it was offered again (`stale`: framed again as possibly out of date). `afterDrop`: it was
   * the reply the previous call dropped before it was spoken, offered at this call's start.
   * `rejectionCode`: the voice service refused the first offer with this code, so it was offered
   * again at once.
   */
  "request.reply-reoffered": { readonly stale: boolean; readonly cut: boolean; readonly afterDrop: boolean; readonly rejectionCode?: string };
  /**
   * The reply was never spoken: the conversation went quiet without it (`quiet`; `reoffered` when
   * that was after its re-offer), the model began it and stopped before its end with nobody
   * speaking over it (`cut`), the call ended (`call-ended`), or the voice service refused its last
   * offer (`append-rejected`, with the service's `rejectionCode`). Its caller is told only for a
   * reply cued in standby or one with a refused append; a dropped call may keep it
   * (`request.reply-kept`).
   */
  "request.reply-unheard": { readonly why: "quiet" | "cut" | "call-ended" | "re-bound" | "append-rejected"; readonly reoffered: boolean; readonly rejectionCode?: string };
  /**
   * The call dropped (it ended without the user choosing to: not a hang-up, a replacement or a
   * handoff) on this reply before it was spoken, and it was the latest such reply, offered only
   * once: it is kept in memory to offer when the next call on the same session is ready.
   */
  "request.reply-kept": NoData;
  /**
   * The reply kept from a dropped call will not be offered, or offered again after the voice session
   * refused its offer: Claude sent a newer reply, during a call or between calls (`newer-reply`),
   * the bridge was bound to another session (`re-bound`), the user ended the conversation
   * (`conversation-ended`), or the next call's voice session did not take the offer
   * (`voice-refused`).
   */
  "request.reply-released": { readonly why: "newer-reply" | "re-bound" | "conversation-ended" | "voice-refused" };
  /**
   * The voice model began the reply and the user spoke over it before its end: stopping was their
   * choice, so it is not offered again (`reoffer`: it was already its re-offer).
   */
  "request.reply-cut-by-user": { readonly reoffer: boolean };
  /**
   * Claude sent a newer reply for the same request before this one was spoken, so this one is no
   * longer followed or offered again (`reoffer`: it was already its re-offer).
   */
  "request.reply-superseded": { readonly reoffer: boolean };
  /** The turn that took the request up ended; whether Claude spoke for it or said nothing. */
  "request.turn-ended": { readonly summary: "spoken" | "silent" };
  /** The bridge briefed a resumed call with the retained conversation. */
  "conversation.resumed": NoData;

  /** The bridge issued an unspoken reply notice to the bound session, without a display receipt. */
  "request.notice-issued": { readonly reason: Exclude<SayNoticeOutcome, "sent"> };
  /** This call records the facts used by the call summary. */
  "call.summary-coverage": NoData;

  // ------------------------------------------------------------ the call and the voice model
  /**
   * A call read the voice settings again, because one was `missing` or OpenAI `refused` the last
   * start over them (401 or 403); what is still missing after the read, by name (empty when the
   * call can go ahead), never a value.
   */
  "voice.settings-reread": {
    readonly reason: "missing" | "refused";
    readonly missing: readonly ("OPENAI_API_KEY" | "OPENAI_PROJECT_ID")[];
  };
  /** A call started: how long creating the voice session took, and whether the user is named. */
  "voice.started": {
    readonly createMs: number; readonly user: "named" | "unnamed"; readonly boundTo: string | null;
    /** A new media session within a call that already has a start. */
    readonly rejoined?: true;
  };
  /** GPT-Live reported entering standby (session.paused). The envelope stamps receipt time. */
  "voice.paused": { readonly eventId: string; readonly clientEventId: string | null };
  /** GPT-Live reported waking inference (session.resumed). The envelope stamps receipt time. */
  "voice.resumed": { readonly eventId: string; readonly clientEventId: string | null };

  /** Commentary was still unacknowledged or had only just been acknowledged when standby arrived. */
  "voice.append-crossed-pause": { readonly clientEventId: string; readonly purpose: string };
  /** Hardware state reported by the person’s audio device. */
  "call.microphone": { readonly lost: boolean };
  /** Final savings calculated at the call boundary, with no conversation content. */
  "call.standby-savings": CallStandbySavings;
  "voice.append-while-paused": {
    readonly purpose: "say" | "reply-reoffer" | "permission-question" | "permission-notice" | "stop-failure" | "request-update";
    readonly chars: number;
    readonly sent: boolean;
  };
  /**
   * A voice start failed. HTTP status and validated provider identifiers describe a failed
   * OpenAI create when available. Local failures carry a null status.
   */
  "voice.start-failed": { readonly status: number | null; readonly detail?: OpenAiStartErrorDetail };
  /** The voice session is accepting appends (`session.started`). */
  "voice.ready": { readonly sinceCreateMs: number };
  /**
   * A phone's voice session held conversation events while the bridge prepared to hand it the
   * call, and some were never delivered: transcript deltas past the staging bound, or everything it
   * held when the session ended before it owned the call (`delegations` is then the requests the
   * voice model handed off on that phone and the agent never got).
   */
  "voice.staged-dropped": { readonly transcriptDeltas: number; readonly delegations: number };
  /** OpenAI rate-limited a voice-session create and the bridge is about to try it again. */
  "voice.create-retry": { readonly attempt: number; readonly of: number; readonly delayMs: number };
  /** The voice session ended (`reason`: GPT-Live's close reason, or "disconnected"). */
  "voice.ended": {
    readonly reason: string;
    /** The media ended and the call remains available to the phone. */
    readonly continuing?: true;
    /**
     * Present only when the sideband socket closed without GPT-Live finishing the session
     * (`reason` is then "disconnected"): the WebSocket close code and reason the socket gave, and
     * how many client events were still unsent (the reason is cut to the protocol's 123 bytes).
     * Absent when GPT-Live ended the session itself.
     */
    readonly sideband?: { readonly code: number; readonly closeReason: string; readonly unsent: number };
    /**
     * Present with `sideband`: milliseconds from the last speech in the call (the user's or the
     * voice model's) to the close, null when nobody had spoken. Short means the connection was
     * lost mid-conversation; long means it had been quiet, as an idle teardown would be.
     */
    readonly msSinceLastVoiceActivity?: number | null;
  };
  /**
   * GPT-Live finalized the session (`session.closed`) and said why, e.g. `close_requested`,
   * `expired` or `connection_lost`. Recorded even when the bridge had already moved to another call.
   */
  "voice.closed": { readonly reason: string };
  /**
   * The voice session reported an error, or its connection failed. `clientEventId` is the
   * `vc_<n>` id of the command the error answered (the id `voice.command.sent` went out under),
   * null when the error answered none.
   */
  "voice.error": {
    readonly source: "server" | "client";
    readonly code: string | null;
    readonly message: string;
    readonly clientEventId: string | null;
  };
  /** One sentence the voice model spoke, per the transcript policy ({@link SpokenText}). */
  "voice.said": SpokenText;
  /** A sentence the voice model spoke was a trigger phrase, which the bridge acts on. */
  "voice.trigger": { readonly trigger: Trigger["kind"] };
  /**
   * The voice model spoke a trigger phrase with no user speech transcribed since it could last
   * have been steered (the pending question, or the call's start); it waits briefly for a late transcript.
   */
  "voice.trigger-unheard": { readonly trigger: Trigger["kind"] };
  /** A trigger phrase was not acted on, and why. */
  "voice.trigger-ignored": {
    readonly trigger: Trigger["kind"];
    readonly why: TriggerIgnoredWhy;
  };
  /** The bridge sent the voice model an append. */
  "voice.command.sent": { readonly kind: VoiceCommandKind; readonly chars: number; readonly clientEventId?: string };
  /** No voice session was up to take an append. */
  /**
   * A stop's wait for the shell call's closing speech ended with some of it unconfirmed: the
   * notice itself, how many late refusals, and (only above zero) how many held replies.
   */
  "voice.shutdown-notice-unconfirmed": { readonly notice: boolean; readonly refusals: number; readonly replies?: number };
  "voice.shell-end-notice-unconfirmed": Record<string, never>;
  "voice.command.dropped": { readonly kind: VoiceCommandKind; readonly chars: number };
  /**
   * An append still held a stop or hang-up phrase when it reached the router's exit, so outside
   * text came in without being named where it was set in; the exit named it before sending.
   */
  "voice.command.named": { readonly kind: VoiceCommandKind };
  /**
   * While a permission was pending, a commentary or thinking append held its approval or denial
   * phrase (outside text that held the secret codeword by chance); the exit named it before sending.
   */
  "voice.command.verdict-named": { readonly kind: VoiceCommandKind };
  /** A call ended: a person hung up, the voice agent did, or the bridge did on its own (`page-lost`, `phone-link-failed`). */
  "call.ended": {
    readonly by: CallEndedBy;
    /** No media session remains to supply a final voice ending. */
    readonly endsRetainedCall?: true;
  };
  /** Phone continuity events correlate by mailbox across replacement media sessions. */
  "call.phone-dropped": {
    readonly reason: string;
    readonly transitions?: readonly { readonly source: string; readonly state: string; readonly ms: number }[];
  };
  "call.phone-rejoined": Record<string, never>;
  /** The provider did not confirm the close sent after losing the original media control path. */
  "call.phone-close-unconfirmed": Record<string, never>;
  "call.rejoin-expired": Record<string, never>;
  "call.rejoin-revoked": Record<string, never>;
  "call.rejoin-refused": { readonly reason: string };
  "mailbox.rejoin-window-limited": { readonly effectiveMs: number };
  /** A hang-up from a page that no longer holds the call was ignored. */
  "call.hang-up-ignored": NoData;
  /** A new call is replacing the one still up (`ids.call` is the one being closed). */
  "call.replaced": NoData;
  /** A call's session opened after the call was hung up, so it is closed at once. */
  "call.setup-cancelled": NoData;
  /** Muting or unmuting at the voice model failed; the page's own mute still holds. */
  "voice.mute-failed": { readonly muted: boolean; readonly error: string };
  /** The laptop's call is moving to a phone. */
  "call.moved-to-phone": NoData;
  /** The page holding the call is gone past the grace period; the call is hung up. */
  "call.page-gone": NoData;
  /** A person placed a call from the bound session; the bridge waits for a page to start it. */
  "call.placed": { readonly callId: string };
  /** No page started a placed call in time, so it did not start. */
  "call.placement-lapsed": { readonly callId: string; readonly waitedMs: number };

  // ------------------------------------------------------------ permissions
  /** A session permission was observed; its id links later terminal evidence without recording tool input. */
  "permission.observed": NoData;
  /** A tool ran after a terminal permission, or no matching completion arrived before the turn ended. */
  "permission.terminal-outcome": { readonly outcome: "approved" | "not-run" };
  /** A permission is held for a voice verdict, for up to `holdMs`. */
  "permission.held": { readonly tool: string; readonly holdMs: number };
  /**
   * The voice model was speaking one of Claude's replies when the permission arrived, so its
   * question waits for the reply to finish, for at most `maxWaitMs`; the terminal dialog shows
   * meanwhile.
   */
  "permission.question-deferred": { readonly maxWaitMs: number };
  /** A deferred permission question was sent, `waitedMs` after the request (`capped`: the reply ran past the wait). */
  "permission.question-asked": { readonly waitedMs: number; readonly capped: boolean };
  /** A permission went straight to the terminal. */
  "permission.fell-through": { readonly reason: "another-pending" | "no-voice" | "voice-standby" };
  /** No voice verdict came within the hold; the terminal prompt takes over. */
  "permission.expired": { readonly holdMs: number };
  /** The voice agent allowed or denied the permission. */
  "permission.resolved": { readonly behavior: "allow" | "deny" };
  /** Claude Code stopped waiting for a voice verdict. */
  "permission.withdrawn": NoData;
  /** The held permission was released to the terminal (`why`, e.g. "the call ended"). */
  "permission.released": { readonly why: string };

  // ------------------------------------------------------------ interrupts and hang-ups
  /** The voice agent spoke the stop phrase; the bridge is interrupting Claude. */
  "interrupt.requested": NoData;
  /** The interrupt was sent by Escape, or (with no Escape path) as a queued stop message. */
  "interrupt.sent": { readonly via: "escape" | "queued-message" };
  /** Sending Escape failed. */
  "interrupt.failed": { readonly error: string };
  /** The voice agent spoke the hang-up phrase; the call ends after `delayMs`. */
  "hangup.scheduled": { readonly delayMs: number };
  /** Hanging up failed. */
  "hangup.failed": { readonly error: string };

  // ------------------------------------------------------------ agent, inbox, hooks, tools
  /** Claude Code sent a notification (`type`, e.g. "idle_prompt"); `msg` carries its text. */
  "agent.notification": { readonly type: string };
  /** The inbox socket took a post. `what` is a spoken request or a plain message. */
  "inbox.post.done": {
    readonly what: "request" | "message";
    readonly bytes: number;
    /** How long the socket took to accept the connection, part of `totalMs`. */
    readonly connectMs: number;
    readonly totalMs: number;
    readonly replyBytes: number;
  };
  /** A hook payload over the body cap was acknowledged and discarded unread (logged once). */
  "hooks.payload-dropped": NoData;
  /**
   * A hook arrived, from the bound session (`bound`) or any other. Hooks from another session are
   * reported at most once a minute per session; `suppressed` counts that session's hooks not
   * reported since its previous event (always 0 for the bound session).
   */
  "hooks.received": { readonly hook: HookName; readonly bound: boolean; readonly suppressed: number };
  /** A `say` call arrived; `outcome` is what the bridge did with it. */
  "tool.say.received": { readonly chars: number; readonly outcome: SayOutcome };

  // ------------------------------------------------------------ mailbox (remote links)
  /** A minted link expired without a phone sending an offer. */
  "mailbox.expired": NoData;
  /** The signing credential expires soon, so the link's lifetime was shortened. */
  "mailbox.link-shortened": { readonly credentialExpiresAt: string; readonly lifetimeS: number };
  /** Reading the phone's offer failed (logged once per link). */
  "mailbox.offer-read-failed": { readonly error: string; readonly cause: MailboxFailureCause };
  /** The phone's offer was unusable (logged once per link). */
  "mailbox.offer-ignored": { readonly reason: string; readonly cause: MailboxFailureCause };
  /** The laptop's call is moving to the phone that answered the link. */
  "mailbox.handing-over": NoData;
  /** A phone already holds the call, so the offer was answered busy. */
  "mailbox.answered-busy": NoData;
  /** The bridge had agreed to stop, so the offer was refused without touching the laptop's call. */
  "mailbox.answered-stopping": NoData;
  /** The phone's offer was answered (`ids.surface` is the phone's client id). */
  "mailbox.answered": NoData;
  /** Uploading the answer failed, so the call it opened is ended. */
  "mailbox.answer-upload-failed": { readonly error: string; readonly cause: MailboxFailureCause };
  /** Answering the phone's offer failed. */
  "mailbox.answer-failed": { readonly error: string; readonly cause: MailboxFailureCause };
  /** Ending the call whose answer could not be uploaded failed too. */
  "mailbox.abort-failed": { readonly error: string; readonly cause: MailboxFailureCause };
  /** Publishing the bridge's status to the phone failed (logged once per call). */
  "mailbox.status-write-failed": { readonly error: string; readonly cause: MailboxFailureCause };
  /**
   * The phone's control object was unusable (logged once per call): it did not open under the
   * call key, as anything another holder of the link writes does not, or it was not a desired
   * state. `error` is why, never the object's contents.
   */
  "mailbox.controls-ignored": { readonly error: string; readonly cause: MailboxFailureCause };
  /**
   * Erasing a slot from the bucket failed, so what it held stays there sealed: an ended call's
   * last status (`slot: "status"`), a consumed offer (`slot: "offer"`) or a phone's consumed media
   * acknowledgement (`slot: "media"`).
   */
  "mailbox.erase-failed": { readonly slot: "status" | "offer" | "media" | "rejoin"; readonly error: string; readonly cause: MailboxFailureCause };

  // ------------------------------------------------------------ surface commands
  /**
   * A surface sent a command the dispatcher had not seen (ids: `surface`, `command`). `name` is
   * as sent, so an unknown command shows up too. Its arguments are never recorded: `call.start`
   * carries an SDP offer.
   */
  "surface.command": { readonly name: string };
  /** A command was applied and the state at `rev` reflects it. Its result is never recorded. */
  "surface.ack": { readonly name: string; readonly rev: number };
  /** A command was not applied, and why. */
  "surface.rejected": { readonly name: string; readonly reason: RejectReason; readonly cause?: PhoneLinkFailureCause | undefined };
  /** A surface said `hello` on the WebSocket (ids: `surface`). */
  "surface.connected": { readonly host: string; readonly role: SurfaceRole };
  /** A greeted surface's WebSocket closed, with its close code (ids: `surface`). */
  "surface.closed": { readonly code: number };
}

/** The kinds of append the bridge sends the voice model. */
export type VoiceCommandKind = VoiceCommand["kind"];

/** The name of an event kind. */
export type EventKind = keyof EventCatalogue;

/** One event as a call site emits it. */
export interface EmitInput<K extends EventKind> {
  readonly level: EventLevel;
  readonly src: EventSource;
  readonly kind: K;
  /** The human sentence for the terminal; the facts a reader filters on belong in `data`. */
  readonly msg: string;
  /** Every correlation id in scope where the event was made. */
  readonly ids?: CorrelationIds;
  readonly data: EventCatalogue[K];
  /** On an event that closes a span (a post, a create, a hold): how long the span took. */
  readonly durMs?: number;
}

/** Where call sites send events. It never throws and never waits on a write. */
export type EventSink = <K extends EventKind>(event: EmitInput<K>) => void;

/** The correlation ids an event carries as top-level keys; `run` is the log's own. */
type FlattenedIds = Omit<CorrelationIds, "run">;

/**
 * One event as the log records it: one JSON line (observability §3.2). The ids are flattened to
 * top-level keys; `data` is whatever the redaction pass left of the emitted data.
 */
export interface LoggedEvent extends FlattenedIds {
  /** The line format's version. */
  readonly v: 1;
  /** When the event was emitted, as an ISO 8601 UTC instant. */
  readonly ts: string;
  /** Position in this run's sequence, from 1, so a reader can spot lost or reordered lines. */
  readonly seq: number;
  /** The bridge process that recorded it. */
  readonly run: string;
  readonly level: EventLevel;
  readonly src: EventSource;
  readonly kind: EventKind;
  readonly msg: string;
  readonly data: unknown;
  readonly durMs?: number;
}
