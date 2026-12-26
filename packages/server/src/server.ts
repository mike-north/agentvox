/**
 * `AgentVoxServer` assembles the whole Agent Vox bridge into one process: the HTTP surface (companion
 * page, hook endpoints, MCP tool proxy, health, and the surface contract on both of its
 * transports: the WebSocket and polling with `POST /api/surface/commands`), the bound Claude Code session, the live
 * GPT-Live session, the {@link DelegationRouter} that connects them, and (when a bucket is
 * configured) the {@link MailboxService} that lets a phone join a call through S3.
 *
 * The HTTP surface has two listeners on one router: the loopback TCP port and the private socket
 * in `~/.agentvox/run/` (see `private-socket.ts`). Terminal-only routes require the socket; the bridge starts only
 * when both are bound, except on Windows, which has no socket. Shutdown bounds the drain of active
 * HTTP connections on both listeners. The surface transport owns closure of upgraded WebSockets.
 *
 * Responsibilities and boundaries:
 *  - Owns connection state (which Claude session is bound, whether voice is up) and publishes the
 *    surface contract's revisioned `BridgeState` through its {@link BridgeStateStore}, the one
 *    state every surface reads.
 *  - Handles surface commands (`bridge/commands.ts` dispatches them): what each command does to
 *    the call, the mute and the conversation is decided here, in one handler per command.
 *  - Delegates every cross-party decision to the router; this module only wires events.
 *  - Binds one Claude session at a time, through one {@link ClaudeCodeAdapter} (`claude/adapter.ts`):
 *    a later `bindSession` closes the earlier adapter (releasing anything it held) and creates the next.
 *    The adapter owns everything Claude-specific: the one delivery path per spoken request (the
 *    session's own plugin's claim, or the inbox fallback for listing-bound sessions), the request envelope, hook
 *    translation, held permissions and the session's description. The hook, request and `say`
 *    routes hand their input to the current adapter; the router hears its events.
 *  - Holds no user name of its own: each call names its user (or not) when it starts.
 *  - Speaks for the bound session only: a `say` or hook from any other session is acknowledged
 *    and ignored (the plugin's hooks and the `say` tool are active in every session where they are
 *    enabled, which for a user-scope install is every session of that user).
 *  - Carries one call at a time: call set-ups run one after another, and the latest start
 *    replaces the call before it, so no GPT-Live session is ever left running unowned.
 *  - Once shutdown begins, accepts neither a new call start nor a placement whose asynchronous
 *    session choice finishes late, even while listeners remain open to drain existing work.
 *  - A person pressing Call in another session is asked before the existing call ends. A clear
 *    in the bound process instead follows its newly reported conversation without ending the call.
 */
import type { Socket } from "node:net";
import { isRecord } from "./util/record.js";
import { unrefTimer, type CancelTimer } from "./util/timers.js";
import { SerialQueue } from "./util/serial-queue.js";
import { withDeadline } from "./util/deadline.js";
import { optional } from "./util/optional.js";
import { errorMessage } from "./util/error-message.js";
import type { PhoneLinkFailureCause } from "@agtvox/contracts";
import { describeLinkFailure } from "./mailbox/link-failure.js";
import { PHONE_SETUP_BUDGET_MS } from "./mailbox/link.js";
import { sendJson } from "./http/router.js";
import {
  HEALTH_PATH, RING_PATH, SAY_HELD_FOR_CALL_OUTCOME, SHELL_END_HANDED_TO_CALL, SHELL_END_NO_NOTICE,
  SAY_NOT_BOUND_SESSION_OUTCOME,
  SAY_NO_LIVE_CALL_OUTCOME,
  SAY_REPLY_UNAVAILABLE_OUTCOME,
  SAY_SENT_OUTCOME,
  SAY_TOKEN_REFUSED_OUTCOME,
  bridgeSocketPath,
  ringRequestSchema,
  callDropReason,
  type CallDropReason,
  type CallEndedBy,
} from "@agtvox/contracts";
import { readFile } from "node:fs/promises";
import { deriveBridgeState } from "./bridge/derive-state.js";
import { CommandDispatcher, CommandRefusal, PAGE_LOST_SETUP_MESSAGE, type CommandHandlers, type CommandResponse } from "./bridge/commands.js";
import { ReplyTokens } from "./bridge/reply-token.js";
import { BridgeStateStore } from "./bridge/state-store.js";
import type { Server as HttpServer } from "node:http";
import { basename, join } from "node:path";
import { CLAUDE_CODE_PLATFORM, ClaudeCodeAdapter, sayReceivedEvent } from "./claude/adapter.js";
import { ShellAgentAdapter, type ListenResult } from "./shell/adapter.js";
import { renderCallStartRow } from "./claude/envelope.js";
import { InboxVerificationError, SessionReports, socketValidationSupported, validateSessionSocket } from "./claude/session-report.js";
import { postToSession } from "./claude/inbox.js";
import { registerSessionReportRoute, registerSessionRetirementRoute } from "./http/session-report-api.js";
import { registerHookRoutes } from "./claude/hooks-receiver.js";
import { createCommandRunner, type CommandRunner } from "./claude/run-command.js";
import { detectInterruptCapability, sendEscape } from "./claude/interrupt.js";
import { focusPage } from "./host/browser-tabs.js";
import { SYSTEM_PROBE, watchSessionPresence, type WatchPresenceOptions } from "./claude/session-presence.js";
import { SessionResolutionError } from "./claude/sessions.js";
import { OpenAiCreateError, startFailureHint } from "./openai/start-failure.js";
import { providerErrorRedactor, redact } from "./observability/redact.js";
import { missingVoiceSettings, STANDBY_IDLE_TIMEOUT_S, type ServerConfig, type VoiceSettings } from "./config.js";
import { DelegationRouter } from "./core/delegation-router.js";
import type { TrackedReply } from "./core/reply-tracker.js";
import { StandbySavings } from "./core/standby-savings.js";
import type { CallStandby, CallStandbySavings, PhoneHandover, SayNoticeOutcome } from "@agtvox/contracts";
import type { SettlementNotice } from "./bridge/agent-adapter.js";
import { claudePhrasebook } from "./claude/phrasebook.js";
import { unboundDelivery } from "./claude/delivery-policy.js";
import { reportShellNotice, shellDispositionNotice, shellRefusal, type NoticeOutcome } from "./shell/disposition.js";
import { HeldReplyWatch } from "./shell/held-reply-speech.js";
import { OWED_SPEECH_RETRY_MS, OwedSpeech, SHELL_STOP_WRITABLE_WAIT_MS, type OwedAttempt } from "./shell/owed-speech.js";
import { containsTriggerPhrase } from "./core/triggers.js";
import type { ReadyResult, ShellEndCallerNotice } from "@agtvox/contracts";
import { HookArrivals } from "./observability/hook-arrivals.js";
import type { SayCall } from "./http/api.js";
import { VoiceUnavailableError, parseBody, registerApiRoutes, registerLocalPost } from "./http/api.js";
import { registerBridgeRoutes } from "./http/bridge-api.js";
import { registerCommandRoutes } from "./http/commands-api.js";
import { companionPageUrl } from "./page-url.js";
import { PendingCallAnswers } from "./http/pending-call-answers.js";
import { REJOIN_HEADER, SurfacePolling } from "./http/surface-polling.js";
import { SayNoticeHandoff } from "./http/say-notice-handoff.js";
import { SurfaceSocket } from "./http/surface-socket.js";
import { registerRequestRoutes } from "./http/requests-api.js";
import { registerContextRoutes } from "./http/context-api.js";
import { registerShellRoutes } from "./http/shell-api.js";
import { Router } from "./http/router.js";
import { peerIsSameUser, peerOwnerSupported } from "./http/peer-owner.js";
import { listenPrivately, preparePrivateSocket, privateSocketSupported, PrivateSocketRefusal, refuseIfBridgeAnswers, socketPathFits } from "./private-socket.js";
import { PEER_REPORTS_LOGGED_PER_CALL, PeerReportLimiter } from "./bridge/peer-report-limiter.js";
import { LiveVoiceSession, boundCloseReason, type LiveSessionDeps, type SidebandClose } from "./openai/live-session.js";
import { MailboxBusyError, MailboxNotPendingError, MailboxService, type InvitationCommit, type LiveCall, type MailboxTimings } from "./mailbox/mailbox.js";
import type { RejoinDisposition } from "./mailbox/rejoin-wire.js";
import { newRunId } from "./observability/event-log.js";
import type { EmitInput, EventKind, EventSink } from "./observability/events.js";
import { createS3Store, type MailboxStore } from "./mailbox/s3-store.js";
import { INVALID_MAILBOX_ENDPOINT } from "./mailbox/settings.js";
import { buildInstructions } from "./openai/prompt.js";
import type {
  AgentEvent,
  BridgeState,
  CallPlacement,
  CommandResult,
  CorrelationIds,
  CallMedia,
  CallPhase,
  ReplyTokenAnswer,
  SayOutcome,
  SessionReport,
  StopBridgeResponse,
  SurfaceEventBody,
  SurfaceIdentity,
  SurfaceRole,
  VoiceCallRequest,
  VoiceCommand,
  VoiceSetting,
} from "@agtvox/contracts";
import type { BoundSession } from "./claude/bound-session.js";

export interface AgentVoxServerOptions {
  readonly config: ServerConfig;
  /** Directory holding the built companion page (`index.html`, `main.js`, `style.css`). */
  readonly publicDir: string;
  /**
   * Where the bridge records what it does, one typed event at a time (see
   * `observability/events.ts`); every event gets the bound session's and the live call's ids
   * added. Nothing is recorded when omitted.
   */
  readonly emit?: EventSink;
  /**
   * This bridge process's run id, shared by its event log and its published state so both name
   * the same run. A fresh one when omitted.
   */
  readonly run?: string;
  /** Network seams of the GPT-Live session; OpenAI's real API when omitted (tests replace it). */
  readonly liveSessionDeps?: LiveSessionDeps;
  /** Mints each call's reply token; random 192-bit tokens when omitted (tests fix it). */
  readonly mintReplyToken?: () => string;
  /**
   * Picks a permission's codeword, avoiding those in the set (the router's own choice when
   * omitted); tests pass a picker whose choice they can predict.
   */
  readonly pickCodeword?: (avoid: ReadonlySet<string>) => string;
  /** How the bound session's presence is checked; the real system calls when omitted. */
  readonly presence?: WatchPresenceOptions;
  /**
   * Storage seam of the remote-link mailbox, used only when `config.mailbox` turns remote links
   * on; the S3 bucket that config names when omitted (tests replace it).
   */
  readonly mailboxStore?: MailboxStore;
  /** The mailbox's poll and heartbeat intervals; its defaults when omitted (tests shorten them). */
  readonly mailboxTimings?: Partial<MailboxTimings>;
  /**
   * How a surface's `session.bind` names a session: resolves its id to the live session the
   * bridge would bind, or throws {@link SessionResolutionError} when there is none. The live
   * bridge uses reports from the session's module; tests may replace the lookup.
   */
  readonly resolveBoundSession?: (sessionId: string) => Promise<BoundSession>;
  /** Tests may replace OS-level inbox validation while exercising the real private route. */
  readonly validateSessionSocket?: (path: string) => Promise<number>;
  /** Decides whose TCP connection this is; the operating system's answer in production. */
  readonly peerIsSameUser?: typeof peerIsSameUser;
  /** Test seams for unsupported hosts and their listing-based Call lookup. */
  readonly socketValidationSupported?: () => Promise<boolean>;
  readonly resolveListedSession?: (sessionId: string) => Promise<BoundSession>;
  /** Isolated inbox directory for listing-based integration tests. */
  readonly listingSocketDir?: string;
  /**
   * The runner for every external command the bridge starts. A caller that ran commands before the
   * bridge existed (the CLI's start-up session lookup) passes the runner it used, so one `close()`
   * stops them all. The bridge makes its own when omitted.
   */
  readonly commands?: CommandRunner;
  /** Raises the pickup page when the user is on a host without the voice band. */
  readonly showRingPage?: (port: number) => void;
  /**
   * Shuts the process down after `POST /api/bridge/stop` agreed to a stop and its answer was
   * written. Without it the route is not mounted: a bridge nothing can exit from has nothing to
   * offer (tests that build a bridge without a process behind it).
   */
  readonly exit?: () => void;
  /**
   * How long a placed call waits for a page to start it before it lapses, read at each placement;
   * {@link PLACEMENT_WAIT_MS} when omitted (tests shorten it).
   */
  readonly placementWaitMs?: () => number;
  /**
   * How long a call start whose page connection dropped waits for that page to reconnect and
   * replay it; `SETUP_RECONNECT_MS` when omitted (tests shorten it or set 0).
   * The established-call page-loss grace applies only after the answer is written.
   */
  readonly setupReconnectMs?: number;
  /**
   * The user's home directory: the bridge's private socket is `<home>/.agentvox/run/<port>.sock`.
   * Required rather than defaulted, so no caller, a test above all, binds the real user's socket by
   * leaving it out.
   */
  readonly home: string;
  /**
   * The platform the bridge treats itself as running on, which decides the socket path's length
   * limit and whether there is a socket at all (not on Windows); `process.platform` when omitted.
   */
  readonly platform?: NodeJS.Platform;
  /**
   * Awaited once the TCP port listens and before the private socket is checked: the window in
   * which a refusal can still close the port again. For tests that hold a client in that window;
   * nothing in the bridge sets it.
   */
  readonly beforePrivateSocket?: (tcpPort: number) => Promise<void>;
  /**
   * Reads the voice settings again, as they are now: the `.env` the bridge loads, under the
   * shell's values. Called only when a call, with none up, finds a setting missing or follows a
   * start OpenAI refused over them (401 or 403), so fixing `.env` and pressing Call again is
   * enough. The settings stay as `config` gave them when omitted.
   */
  readonly rereadVoiceSettings?: () => VoiceSettings;
}

/**
 * How long a ring waits for pickup, including time to reach the page and answer a microphone
 * prompt. The deadline bounds how long the originating session is reserved.
 */
export const PLACEMENT_WAIT_MS = 300_000;

/**
 * Call-owner prefix for calls answered through the mailbox. Such a phone has no socket to this
 * bridge, so its "page gone" signal never applies.
 */
const MAILBOX_OWNER_PREFIX = "mailbox:";

/**
 * How long the bridge waits after the call's page loses its surface socket before hanging up.
 * Long enough for a reload or a brief network blip to reconnect, short enough that a closed tab
 * does not leave the microphone open.
 */
const PAGE_GONE_GRACE_MS = 5000;

/**
 * A cancelled call set-up: the session it opened (if any) was closed at once, and
 * the call it was for will not start.
 */
export class CallSetupCancelledError extends Error {
  constructor(message = "The call was hung up while it was being set up.") {
    super(message);
    this.name = "CallSetupCancelledError";
  }
}

/** Maximum provider wait for a voice create, including the complete response body. */
const VOICE_CREATE_DEADLINE_MS = 20_000;

/** Shutdown gives an outstanding create a shorter chance to return an ID we can close. */
const SHUTDOWN_VOICE_CREATE_DEADLINE_MS = VOICE_CREATE_DEADLINE_MS / 2;

/** The provider did not complete a voice create within its request budget. */
class VoiceCreateTimeoutError extends Error {
  constructor() {
    super("The voice service took too long to start the call. Try again.");
    this.name = "VoiceCreateTimeoutError";
  }
}

/** A resolved session choice that must still be current when the call adopts it. */
interface SessionChoice {
  readonly session: BoundSession;
  readonly current: () => boolean;
  readonly listingBased: boolean;
}

/** The reason a call start or placement is refused once the bridge has agreed to stop. */
const BRIDGE_STOPPING_REASON = "The bridge is stopping.";

/**
 * The name the event log gives an agent's `ready` where a surface's id would go: `ready` arrives
 * on a tool route, not from a surface, and this keeps a bind it made distinguishable from a
 * person's Call.
 */
const READY_SURFACE_ID = "agent-ready";

/** What `ready` answers when its caller went away or its deadline passed before anything bound. */
const READY_ABANDONED = "The request ended before Agent Vox could ready this session; nothing changed.";

/** A cancelled page search leaves the bridge's session selection in effect. */
const READY_FOCUS_ABANDONED = "The request ended while bringing up the page. Check the destination before pressing Call.";

/** The decision deadline includes waiting for earlier choices and ends before the focus phase. */
export const READY_SERVER_DEADLINE_MS = 12_000;

/**
 * How long `ready` waits for the browser to raise an existing page tab before answering without
 * it; the caller then opens the page. Short, so a slow AppleScript cannot hold the answer.
 */
const READY_FOCUS_MS = 3000;

/**
 * A call start refused because the bridge has agreed to stop: a call that came up now would be cut
 * by the exit with nobody having agreed to that. Surfaces see it as a `not-allowed-now` refusal.
 */
export class BridgeStoppingError extends Error {
  constructor() {
    super(BRIDGE_STOPPING_REASON);
    this.name = "BridgeStoppingError";
  }
}

/** One requested call set-up, from the request until its session opens or it fails. */
/** Writes a staged phone's SDP answer and waits until the phone confirms its media; aborts with the set-up. */
type StagedAnswerPublisher = (sdp: string, signal: AbortSignal) => Promise<void>;

interface CallSetup {
  /** The page (or mailbox phone) that asked for the call, which will own it. */
  readonly clientId: string | null;
  /** The laptop call present when a phone offer was accepted, if one was already live. */
  readonly reservedLaptop: LiveVoiceSession | null;
  /** The call this setup was authorized to continue by handover. */
  handover: symbol | undefined;
  /** The laptop is closing for this handover and the phone has yet to take ownership. */
  closingLaptop: boolean;
  /** A replacement media session within the same retained phone call. */
  readonly rejoining: boolean;
  /** Aborts when the set-up is cancelled, which also stops a phone's voice setup that has begun. */
  readonly voiceSignal: AbortSignal;
  /**
   * Whether a transport writes this setup's SDP answer and reports when it did (a surface command
   * or the mailbox). Such a setup's session stays `connecting` until the answer is written; a
   * direct start, with no transport to report, is live as soon as its session opens.
   */
  readonly hasResponseLifetime: boolean;
  /**
   * Tells the transport its pending answer no longer opens a call, because the session it names
   * closed before the answer was written; a later replay is then refused rather than handed it.
   */
  readonly voidAnswer: () => void;
  /** The session this setup promoted, if its answer is still tied to a response. */
  promoted?: LiveVoiceSession;
  /** The first reason the request lost authority to open a call. */
  cancellation?: CallSetupCancelledError;
  /** Wakes any preparation gate so cancelled storage cannot block the setup queue. */
  readonly releasePreparation: (reason?: Error) => void;
}

/**
 * What `call.setMuted` does when no call is up (architecture review C3): it is acknowledged with
 * nothing changed. There is no mic to record a mute for, and a media surface never sees its own
 * mute refused. Refusing it instead would be one line here:
 * `throw new CommandRefusal("not-allowed-now", "No call is up to mute.")`.
 */
/** Who ended a call at a person's request, as the `call.ended` event records it. */
type HangUpSource = Extract<CallEndedBy, "terminal" | "page" | "phone">;

/** Why the bridge ends a call with no person asking; see {@link CallEndedBy}. */
type BridgeHangUpCause = Extract<CallEndedBy, "page-lost" | "phone-link-failed">;

/** How the event log words a call ended by each source other than the agent and a phone takeover. */
const HANG_UP_MESSAGES: Readonly<Record<HangUpSource | BridgeHangUpCause, string>> = {
  terminal: "voice session ended from the terminal",
  page: "voice session ended by its page",
  phone: "voice session ended by the phone",
  "page-lost": "voice session ended because its page was lost",
  "phone-link-failed": "voice session ended because the phone never received its answer",
};

/**
 * Why the bridge asked a live voice session to close: who or what ended the call (as the
 * `call.ended` event records it), a newer call replacing it, or the bridge stopping. A session
 * that closes with none of these recorded was ended by the service or its connection.
 */
type CloseRequest = CallEndedBy | "replaced" | "bridge-stopping" | "phone-rejoining";

/**
 * Which call endings leave the reply the call ended on unheard for the next call, as a dropped
 * call does: the endings the user did not choose. A page that vanished past its grace period and
 * a phone that never received its answer count, since nobody asked for the call to end; a
 * hang-up by anyone, a replacement call, a handoff to the phone and the bridge stopping do not.
 * An ending with no close request (the service closed the session, or its connection was lost)
 * always counts. This is the one place that decides it.
 */
const ENDING_LEAVES_REPLY: Readonly<Record<CloseRequest, boolean>> = {
  terminal: false,
  page: false,
  phone: false,
  agent: false,
  "moved-to-phone": false,
  "page-lost": true,
  "phone-link-failed": true,
  "phone-rejoin-expired": true,
  "ended-from-laptop": false,
  "phone-rejoining": true,
  replaced: false,
  "bridge-stopping": false,
};

/** Whether a call ended after `request` (null: none) leaves its unheard reply for the next call. */
function endingLeavesReply(request: CloseRequest | null): boolean {
  return request === null || ENDING_LEAVES_REPLY[request];
}

/** The hang-up source a surface's `call.hangUp` counts as: its own page, the phone, or elsewhere. */
function hangUpSource(role: SurfaceRole): HangUpSource {
  if (role === "media") return "page";
  if (role === "remote-media") return "phone";
  return "terminal";
}

/**
 * Why a call can't go ahead while voice settings are missing, naming them (never their values).
 * The bridge reads `~/.agentvox/.env` again on the next Call, so pressing it again is all that's needed once
 * they are added.
 */
function cantCallMessage(missing: readonly VoiceSetting[]): string {
  const many = missing.length > 1;
  return `Can't call: ${missing.join(" and ")} ${many ? "aren't" : "isn't"} set in ~/.agentvox/.env or your shell. Add ${many ? "them" : "it"}, then press Call again.`;
}

function muteWithNoCall(): void {
  // Acknowledged, nothing to record.
}

/**
 * Reads the current cancellation, which can change while awaiting asynchronous work.
 */
function setupCancellation(setup: CallSetup): CallSetupCancelledError | undefined {
  return setup.cancellation;
}

/** The peer-report budget shared by every surface that reports while holding no call. */
const NO_CALL_KEY = "no call";

/** Where the TCP port listens, and the only address a client of it may connect from. */
const LOOPBACK_ADDRESS = "127.0.0.1";

/** Bounds a credential lookup so a stalled provider cannot hold the diagnostic request open. */
async function credentialExpiryWithDeadline(store: MailboxStore): Promise<Date | null> {
  return withDeadline(store.credentialExpiry(), 3000,
    () => Object.assign(new Error(), { name: "CredentialResolutionTimeout" }));
}

export class AgentVoxServer {
  readonly #opts: AgentVoxServerOptions;
  /** The current run's private session reports; never published or persisted. */
  readonly #sessionReports: SessionReports;
  /** Reaps credentials for sockets whose ownership can no longer be established. */
  readonly #reportSweep: ReturnType<typeof setInterval>;
  /**
   * Records an event with the ids the bridge has in scope added: the bound session and the live
   * call. Ids the event names itself win (a `say` from another session names that session).
   * Setup events can supply their own call correlation without inheriting the current call.
   */
  readonly #emit = <K extends EventKind>(event: EmitInput<K>, inheritCall = true): void => {
    const ids: CorrelationIds = { ...this.#scopeIds(inheritCall), ...event.ids };
    this.#opts.emit?.(Object.keys(ids).length === 0 ? event : { ...event, ids });
  };
  readonly #router = new Router({ emit: this.#emit, admitPeer: (socket) => this.#admitPeer(socket) });
  readonly #callAnswers: PendingCallAnswers;
  /** Port actually bound, known once {@link listen} resolves; the page's address derives from it. */
  #port: number | null = null;
  /** Surface (the page's id, or a mailbox phone's prefixed id) that owns the live call, when known. */
  #callOwner: string | null = null;
  /** Bounds the page peer-state reports that reach the event log. */
  readonly #peerReports = new PeerReportLimiter();
  /** Pending hang-up after the owning page's socket vanished; cancelled if it reconnects. */
  #ownerGoneTimer: CancelTimer | null = null;
  readonly #delegation: DelegationRouter;
  /** The live call's reply token (see `bridge/reply-token.ts`); never in state, logs or notices. */
  readonly #replyTokens: ReplyTokens;
  /** Reports hook arrivals as events, rate-limiting sessions other than the bound one. */
  readonly #hookArrivals = new HookArrivals({ emit: (event) => { this.#emit(event); } });
  /** Present only when a mailbox bucket is configured; mints remote links and answers phones. */
  readonly #mailbox: MailboxService | null;
  /** The bridge's own signing provider, shared with its mailbox. */
  readonly #mailboxStore: MailboxStore | null;
  /** Most recent failure during minting, kept only as a safe class. */
  #lastMintFailure: PhoneLinkFailureCause | null = null;
  /** Every external command the running bridge starts (session lookups, page focus, interrupts); {@link close} stops them. */
  readonly #commands: CommandRunner;
  /** The TCP listener, which serves the page and, today, every route. */
  #http: HttpServer | null = null;
  /** The private socket's listener; null before {@link listen} and on Windows. */
  #socketHttp: HttpServer | null = null;
  /** Where the private socket is bound, once it is. */
  #socketPath: string | null = null;
  /** The bound session's adapter; null until a session is bound. At most one exists at a time. */
  #adapter: ClaudeCodeAdapter | null = null;
  #shell: ShellAgentAdapter | null = null;
  /** Pending cuts outlive a rebind and are retired together when shell delivery settles. */
  readonly #shellCaptures = new Map<string, symbol>();
  readonly #startedShellSessions = new Set<string>();
  readonly #endedShellSessions = new Set<string>();
  #shellStartLink: { link: string | null; mailboxId: string | null } | null = null;
  #shellCall: symbol | undefined;
  /**
   * The session-end notice owed to the call that held the ended session. `attemptedOn` is the
   * voice session it was handed to; until then it is held and retried, and `heldReported` keeps
   * the warning about holding it to one.
   */
  #shellEndNotice: { call: symbol; notices: readonly SettlementNotice[]; attemptedOn?: LiveVoiceSession; heldReported?: boolean } | undefined;
  /** Shell replies, and through its retry the session-end notice, that a call refused and is still owed. */
  readonly #owedSpeech = new OwedSpeech({
    speak: (call, requestId, text) => this.#speakOwedReply(call, requestId, text),
    settle: (requestId, outcome) => { this.#shell?.settle(requestId, outcome); },
    spoken: (requestId) => { this.#shell?.heldReplySpoken(requestId); },
    retryNotices: () => this.#retryShellEndNotice(),
  });
  /** Watches for speech of the held replies a stop speaks, while it waits for the call to take speech. */
  #stopReplies: HeldReplyWatch | null = null;
  #shellDrop: { call: symbol; owner: string | null } | null = null;
  #startupUsed = false;
  #startupAbandoned: string | null = null;
  /** Distinguishes successive bindings even when they point to the same session. */
  #bindingGeneration = 0;
  /** Stops the router hearing {@link #adapter}'s events. */
  #unsubscribeAdapter: (() => void) | null = null;
  /** Whether the terminal asked for the microphone to be muted; reset per call. */
  #muted = false;
  #live: LiveVoiceSession | null = null;
  /**
   * An opened provider session that is still connecting while its transport writes the SDP, and
   * how to tell that transport the answer is void if the session closes first.
   */
  #awaitingAnswer: { readonly live: LiveVoiceSession; readonly voidAnswer: () => void } | null = null;
  /**
   * The call being wound down, while the router records how it ended (requests and replies it
   * leaves behind): those events belong to that call, though it no longer accepts appends.
   */
  #endingCall: string | null = null;
  /** A replacement session uses the identifier of the phone call's first media session. */
  readonly #correlatedCalls = new WeakMap<LiveVoiceSession, string>();
  #retainedPhoneCall: string | null = null;
  /** Best-effort close of media left behind by a lost sideband, before starting its replacement. */
  #detachedPhoneClose: Promise<void> | null = null;
  /**
   * Serializes call set-ups even when one fails, so they never overlap.
   */
  readonly #callSetups = new SerialQueue();
  #creatingVoice: AbortController | null = null;
  /** Call set-ups requested and not yet finished, oldest first; the call is `connecting` while any is not cancelled. */
  readonly #setups: CallSetup[] = [];
  /** How many hang-ups are waiting for the live session to close; the call is `ending` meanwhile. */
  #closing = 0;
  /**
   * Why the bridge asked each live session to close, kept until its finalizer runs. A completed
   * close wait is an end even when the transport reports closure later, and is still the ending
   * the bridge asked for, never a drop.
   */
  readonly #closeRequests = new WeakMap<LiveVoiceSession, CloseRequest>();
  /**
   * Idempotent per-session cleanup, shared by voice events and the completed close wait so token
   * retirement and router cleanup do not depend on when the transport reports closure.
   */
  readonly #liveFinalizers = new WeakMap<LiveVoiceSession, () => void>();
  /**
   * A call placed from the bound session that no page has started yet (the contracts package's
   * `CallPlacement`); null when none. It belongs to the bound session, so a bind elsewhere
   * clears it.
   */
  #placement: CallPlacement | null = null;
  /** The binding that a waiting ring invites the page to answer. */
  #placementBindingGeneration: number | null = null;
  /** A waiting ring can own the adapter across a session clear, without extending its deadline. */
  #temporaryPlacementBinding = false;
  /** An occupied idle binding stays put until the page accepts a ring targeting another session. */
  #ringTarget: SessionChoice | null = null;
  /** Cold ring startup can resolve an inbox before listening without binding it before pickup is requested. */
  #ringStartupSession: SessionChoice | null = null;

  /**
   * Whether shutdown is being committed, either by an accepted stop or {@link close}. No new call
   * may start or be placed while true because process exit would cut it. A stop that cannot finish
   * its required hang-up restores normal operation.
   */
  #stopping = false;
  #shutdownStarted = false;
  /**
   * The shell call's closing notice, once a stop or shutdown has started telling it: its outcome,
   * or null when there was no caller to tell.
   */
  #shellShutdown: Promise<NoticeOutcome | null> | undefined;
  /** Last unexpected end; person-driven call actions clear it alongside placements. */
  #dropped: CallDropReason | null = null;
  /** Marks a waiting placement lapsed once it has waited too long. */
  #placementTimer: CancelTimer | null = null;
  /**
   * The id of the call that is up or being placed, which a `busy` answer names and a person's
   * yes sends back. A placement mints it and the call a page starts for it keeps it; a call no
   * placement asked for gets a fresh one.
   */
  #callId: string | null = null;
  /** How many call ids have been minted this run. */
  #callIds = 0;
  /**
   * Settles once every command that chooses the bound session (`call.place`, `session.bind`) has
   * finished. Each waits on it, so "is a call up on another session?" and the bind that follows
   * are one step: two sessions pressing Call at once cannot both win.
   */
  readonly #sessionChoices = new SerialQueue();
  /**
   * The OpenAI key and project a call uses: `config`'s at first, replaced when a call reads them
   * again (see {@link AgentVoxServerOptions.rereadVoiceSettings}). They are only replaced with no
   * call up, so nothing a live call holds changes under it.
   */
  #voiceSettings: VoiceSettings;
  /**
   * OpenAI refused the last call start over the settings (401 or 403) and they have not been read
   * again since. A refused start has already ended any call, so this is only ever set with none up.
   */
  #voiceSettingsRefused = false;
  /** The current call alone can accrue standby time or queue notifications. */
  #standbySavings: StandbySavings | null = null;
  #lastStandbySavings: CallStandbySavings | null = null;
  #standbyPaused = false;
  /** Standby requires both the operator preference and a page that can present its cues. */
  #callStandbyEnabled: boolean | null = null;
  /** The microphone owner can produce the disconnect tone locally. */
  #callHasCues = false;
  /** Correlated notes stay visible across wake until the router can report their disposition. */
  readonly #waitingNoteIds = new Set<string>();
  #undeliveredNotes = 0;
  #waitingNotes = 0;
  /** The surface contract's state, revisioned; see `bridge/state-store.ts`. */
  readonly #stateStore: BridgeStateStore;
  /** Brief display hand-offs to the bound session's plugin; see `http/say-notice-handoff.ts`. */
  readonly #sayNotices: SayNoticeHandoff;
  readonly #dispatcher: CommandDispatcher;
  /** The surfaces' WebSocket at `/api/surface`. */
  readonly #surfaces: SurfaceSocket;

  constructor(opts: AgentVoxServerOptions) {
    this.#opts = opts;
    this.#commands = opts.commands ?? createCommandRunner();
    this.#sessionReports = new SessionReports((path) => this.#validateInbox(path));
    this.#reportSweep = setInterval(() => { void this.#sessionReports.prune(); }, 30_000);
    this.#reportSweep.unref();
    this.#voiceSettings = { openaiApiKey: opts.config.openaiApiKey, openaiProjectId: opts.config.openaiProjectId };
    this.#delegation = new DelegationRouter({
      agent: () => this.#shell ?? this.#adapter,
      unboundPhrases: claudePhrasebook,
      unboundDelivery,
      ...optional({ pickCodeword: opts.pickCodeword }),
      sendVoice: (command: VoiceCommand) => {
        return this.#live?.tryAppend(command) ?? false;
      },
      hangUp: () => this.#endVoiceForAgent(),
      onHangUpScheduled: () => { this.#cancelSetups({ phoneOnly: true }); },
      ui: (event) => {
        this.#broadcast(event);
      },
      onStatusChanged: () => {
        this.#standbySavings?.requestPending(this.#delegation.requestsInFlight().length > 0, performance.now());
        this.#publishStatus();
      },
      onStandbyNote: (id) => { this.#noteWaiting(id); },
      onStandbyNoteSettled: (id, outcome, reply) => {
        if (!this.#waitingNoteIds.delete(id)) return;
        if (outcome !== "voiced") {
          this.#undeliveredNotes += 1;
          if (reply !== undefined) this.#reportReplyNotHeard(reply, outcome);
        }
        this.#publishStatus();
      },
      onRefusedReplyUnheard: (reply, outcome) => { this.#reportReplyNotHeard(reply, outcome); },
      emit: this.#emit,
      logTranscript: opts.config.logTranscript,
      briefTerminalWork: opts.config.briefTerminalWork,
      // The call dropped and the router kept this reply for the next one: the session's user is
      // told it is not lost. The binding is still the call's, since the call is only now ending.
      replyKept: (text, requestId) => {
        this.#publishSayNotice({ sessionId: this.boundSession?.sessionId ?? null, text }, "kept-for-next-call", requestId);
      },
    });

    const mailboxConfig = opts.config.mailbox;
    const mailboxStore = mailboxConfig === null ? null : (opts.mailboxStore ?? createS3Store(mailboxConfig));
    this.#mailboxStore = mailboxStore;
    const mailbox =
      mailboxStore === null
        ? null
        : new MailboxService({
            store: mailboxStore,
            // Read at mint time, so a page rebuilt while the bridge runs is picked up.
            pageHtml: () => readFile(join(opts.publicDir, "remote.html")),
            reserveCall: (call, mailboxId) => {
              if (this.#delegation.hangUpScheduled) return null;
              // The mailbox writes its answer once and has no replay to refuse.
              const reserved = this.#reserveVoiceSession(
                { ...call, clientId: `${MAILBOX_OWNER_PREFIX}${call.clientId}` },
                mailboxId,
                () => undefined,
                AbortSignal.timeout(PHONE_SETUP_BUDGET_MS),
              );
              return {
                answerOffer: async (commit, publishStagedAnswer) => (await reserved.start(commit, publishStagedAnswer)).sdpAnswer,
                answerWritten: reserved.answerWritten,
                cancellation: reserved.cancellation,
                release: reserved.release,
              };
            },
            reserveRejoin: (call, mailboxId) => {
              if (this.#stopping || this.#pendingCall() !== undefined || this.#delegation.hangUpScheduled ||
                (this.#live !== null && this.#closeRequests.has(this.#live)) || this.#shell?.closed === true) return null;
              if (this.#liveCall() !== "phone" && this.#mailbox?.awaitingRejoin == null) return null;
              const reserved = this.#reserveVoiceSession(
                { ...call, clientId: `${MAILBOX_OWNER_PREFIX}${call.clientId}` },
                mailboxId, () => undefined, AbortSignal.timeout(PHONE_SETUP_BUDGET_MS), true,
              );
              return {
                answerOffer: async (commit, publish) => (await reserved.start(commit, publish)).sdpAnswer,
                answerWritten: reserved.answerWritten,
                cancellation: reserved.cancellation,
                release: reserved.release,
              };
            },
            rejoinExpired: () => { this.#finishPhoneRejoin("phone-rejoin-expired", "expired"); },
            rejoinCommitFailed: () => { this.#finishPhoneRejoin("phone-link-failed", "ended"); },
            onMinted: () => { this.#finishPhoneRejoin("ended-from-laptop", "continued"); },
            ...optional({ rejoinMinutes: opts.config.phoneRejoinMinutes }),
            liveCall: () => this.#liveCall(),
            // The store is built just below; both are read only once a phone holds a call.
            state: () => ({
              run: this.#stateStore.run,
              rev: this.#stateStore.rev,
              state: this.#stateStore.state,
            }),
            dispatch: (surface, command, transport) => this.#dispatcher.dispatch(surface, command, transport),
            stopping: () => this.#stopping,
            onChanged: () => {
              this.#publishStatus();
            },
            emit: this.#emit,
            ...optional({ timings: opts.mailboxTimings }),
          });
    this.#mailbox = mailbox;
    this.#replyTokens = new ReplyTokens(opts.mintReplyToken);
    this.#stateStore = new BridgeStateStore(this.#deriveState(), opts.run ?? newRunId());
    this.#sayNotices = new SayNoticeHandoff(this.#stateStore);
    if (mailbox !== null) {
      this.#stateStore.subscribe(() => {
        mailbox.noteStateChanged();
      });
    }
    this.#dispatcher = new CommandDispatcher({
      handlers: this.#commandHandlers(),
      currentRev: () => this.#stateStore.rev,
      emit: this.#emit,
    });
    const dispatch = this.#dispatcher.dispatch.bind(this.#dispatcher);
    this.#callAnswers = new PendingCallAnswers(dispatch, opts.setupReconnectMs);
    this.#surfaces = new SurfaceSocket({
      store: this.#stateStore,
      dispatch,
      emit: this.#emit,
      callAnswers: this.#callAnswers,
      onSurfaceSeen: (id) => {
        this.#emit({ level: "info", src: "surface", kind: "page.socket.opened", msg: "surface socket opened", ids: { surface: id }, data: {} });
        this.#pageBack(id);
      },
      onSurfaceGone: (id) => {
        const holdsCall = this.#callOwner === id;
        this.#emit({
          level: "info",
          src: "surface",
          kind: "page.socket.closed",
          msg: `surface socket closed${holdsCall ? " (it holds the call)" : ""}`,
          ids: { surface: id },
          data: { holdsCall },
        });
        this.#pageGone(id);
      },
    });

    this.#router.on("GET", "/api/phone-link-readiness", async (req, res, ctx) => {
      if (ctx.listener !== "socket") { sendJson(res, 403, { error: "private socket required" }); return; }
      if (this.#mailboxStore === null) { sendJson(res, 404, { error: "phone links not configured" }); return; }
      let credentials: PhoneLinkFailureCause | null = null;
      let expiry: Date | null = null;
      try {
        expiry = await credentialExpiryWithDeadline(this.#mailboxStore);
        if (expiry !== null && expiry.getTime() <= Date.now()) credentials = "credentials";
      } catch (error) { credentials = describeLinkFailure(error).cause; }
      const rejoin = req.headers[REJOIN_HEADER] === "1"
        ? this.#mailbox?.rejoinReadiness(expiry, credentials === null) : undefined;
      sendJson(res, 200, { credentials, lastMintFailure: this.#lastMintFailure, ...optional({ rejoin }) });
    });
    this.#surfaces.register(this.#router);
    registerHookRoutes(this.#router, {
      isBoundSession: (sessionId, cwd) => this.#adapter?.isBoundSession(sessionId, cwd) ?? false,
      onEvent: (event) => {
        this.#adapter?.acceptHookEvent(event);
      },
      emit: this.#emit,
      onHookReceived: (hook, sessionId, bound) => {
        this.#hookArrivals.record(hook, sessionId, bound);
      },
    });
    registerSessionReportRoute(this.#router, async (report) => {
      const retired = await this.#sessionReports.put(report);
      const bound = this.#adapter?.session;
      if (bound?.sessionId && bound.sessionId !== report.sessionId &&
          (retired.includes(bound.sessionId) || bound.socketPath === report.socketPath)) {
        const followsRing = this.#ringOwnsBinding();
        if (!followsRing) this.#lapseRingForBindingChange();
        this.#sessionReports.retire(bound.sessionId, bound.socketPath);
        this.#replyTokens.retire();
        if (this.#live !== null) this.#replyTokens.begin();
        this.#delegation.onSessionCleared();
        this.#adapter?.followClearedSession({ ...bound, sessionId: report.sessionId, cwd: report.cwd, token: report.token, socketPath: report.socketPath, label: basename(report.cwd) });
        this.#bindingGeneration += 1;
        if (followsRing) this.#placementBindingGeneration = this.#bindingGeneration;
        this.#mailbox?.retireInvalidInvitation();
        this.#publishStatus();
      }
      if (bound?.sessionId === report.sessionId) this.#adapter?.sessionReported();
    }, () => this.#socketValidationSupported());
    registerSessionRetirementRoute(this.#router, async (event) => {
      if (!(await this.#socketValidationSupported())) return;
      const accepted = await this.#sessionReports.end(event);
      const bound = this.#adapter?.session;
      if (!accepted || bound?.sessionId !== event.sessionId || bound.socketPath !== event.socketPath) return;
      if (!this.#ringOwnsBinding()) this.#lapseRingForBindingChange();
      this.#bindingGeneration += 1;
      this.#adapter?.retireSession();
      this.#mailbox?.retireInvalidInvitation();
      this.#publishStatus();
    });
    registerRequestRoutes(this.#router, {
      claim: ({ sessionId }) => this.#adapter?.claim(sessionId) ?? null,
      delivered: (report) => this.#adapter?.delivered(report) ?? false,
      dropped: (report) => report.reason === "session-changed" ? (this.#adapter?.sessionChanged(report) ?? false) : (this.#adapter?.dropped(report) ?? false),
    });
    registerContextRoutes(this.#router, {
      claim: ({ sessionId, compatible }) => this.#adapter?.claimContext(sessionId, compatible) ?? null,
      receipt: ({ sessionId, id, stored }) => this.#adapter?.contextReceipt(sessionId, id, stored) ?? false,
      fallback: ({ sessionId, requestId, reason }) => this.#adapter?.contextFallback(sessionId, requestId, reason) ?? false,
    });
    registerApiRoutes(this.#router, {
      say: (call, listener, signal) => this.#say(call, listener, signal),
      replyToken: (sessionId) => this.#replyTokenFor(sessionId),
      ready: (sessionId, signal) => this.readyCall(sessionId, signal),
      run: this.#stateStore.run,
    });
    registerShellRoutes(this.#router, {
      start: (id, user, signal) => this.startShellWithInvitation(id, user, signal),
      startResult: (id) => this.#shellStartResult(id),
      end: (id, signal) => this.endShellSession(id, signal),
      listen: (...args) => this.listenShell(...args),
      validateDelivery: (id, deliveryId) => this.#stopping || this.#shell?.matches(id) !== true ? "wrong-session"
        : this.#shell.validateDelivery(deliveryId) ? "current" : "delivery-expired",
      beginOutput: (id, deliveryId) => this.#stopping || this.#shell?.matches(id) !== true ? "wrong-session"
        : this.#shell.beginOutput(deliveryId) ? "current" : "delivery-expired",
      confirmOutput: (deliveryId) => { if (!this.#stopping) this.#shell?.confirmOutput(deliveryId); },
      mint: (id, user, signal) => this.#mintShellInvitation(id, user, signal),
      status: () => this.shellStatus(),
    });
    const polling = new SurfacePolling({
      store: this.#stateStore,
      dispatch: (surface, command, transport) => this.#dispatcher.dispatch(surface, command, transport),
      notices: this.#sayNotices,
    });
    polling.registerSnapshot(this.#router);
    registerCommandRoutes(this.#router, {
      callAnswers: this.#callAnswers,
      dispatch,
      polling,
    });
    registerLocalPost(this.#router, RING_PATH, async (res, ctx) => {
      const parsed = await parseBody(ringRequestSchema, res, ctx);
      if (!parsed.ok) return;
      try {
        const message = await this.#choosingSession(() => this.#ringFromSession(parsed.value.sessionId));
        sendJson(res, 200, { ok: true, message });
      } catch (error) {
        const message = error instanceof CommandRefusal ? error.message : "Can't ring: could not verify the invoking session.";
        sendJson(res, 409, { ok: false, message });
      }
    }, { socketOnly: true });
    if (opts.exit !== undefined) {
      registerBridgeRoutes(this.#router, { stop: (options) => this.#decideStop(options), exit: opts.exit });
    }
    this.#router.serveStatic(opts.publicDir);
  }

  /**
   * Decides a person's request to stop the bridge. A call that is up, being set up, ending, or
   * placed and waiting for its page blocks the stop, since it may be someone's live conversation;
   * `hangUp` is the person agreeing to end it, and the call is hung up the usual way (so the page,
   * the phone and the band see it end) before the stop is agreed to. Stops nothing itself.
   */
  async #decideStop(options: { readonly hangUp: boolean }): Promise<StopBridgeResponse> {
    const blocking = (): Exclude<CallPhase, "idle"> | "placed" | null => {
      const phase = this.#callPhase();
      if (phase !== "idle") return phase;
      return this.#placement?.status === "waiting" ? "placed" : null;
    };
    const phase = blocking();
    if (phase === null) {
      this.#stopping = true;
      return stoppingAnswer(await this.#settleShellForShutdown());
    }
    if (!options.hangUp) {
      return { ok: false, outcome: "call-not-idle", phase, session: this.boundSession?.label ?? null };
    }
    // Refuse new calls from here on, so none comes up between the hang-up and the exit.
    this.#stopping = true;
    let told: NoticeOutcome | null;
    try {
      told = await this.#settleShellForShutdown();
      await this.#hangUp({ host: "cli", role: "launcher", id: "stop" });
    } catch (err) {
      // A signal may have started shutdown while the hang-up was pending.
      this.#stopping = this.#shutdownStarted;
      if (!this.#shutdownStarted) this.#shellShutdown = undefined;
      throw err;
    }
    return stoppingAnswer(told);
  }

  /** Only unsupported checking falls back to the listing; a failed proof stays a refusal. */
  #socketValidationSupported(): Promise<boolean> {
    return this.#opts.socketValidationSupported?.() ?? (this.#opts.validateSessionSocket !== undefined
      ? Promise.resolve(true) : socketValidationSupported({ platform: this.#opts.platform ?? process.platform }));
  }

  #settleShellForShutdown(): Promise<NoticeOutcome | null> {
    return this.#shellShutdown ??= this.#reportShellShutdown();
  }

  /**
   * Retires the shell session's requests and tells the shell call what became of them. Resolves
   * with what the caller was told, or null when no call could be told (none is up, or it is
   * already being closed).
   */
  async #reportShellShutdown(): Promise<NoticeOutcome | null> {
    const shell = this.#shell;
    if (shell === null) return null;
    // A setup queued before stop cannot replace the call while its notice is playing.
    this.#cancelSetups();
    const live = this.#live;
    // A reply the bridge holds is spoken below, so its request is not reported as lost.
    this.#owedSpeech.settleAll(this.#shellCall);
    const pending = this.#shellEndNotice;
    const notices = shell.closed
      ? pending !== undefined && pending.call === this.#shellCall ? pending.notices : []
      : this.#delegation.settleDelivery(shell.deliveryPolicy, this.#shellCall, "bridge-stopping");
    // Keep a long poll open until the listener itself shuts down, so it sees bridge loss.
    if (!shell.waiting) shell.close();
    if (live === null || this.#closeRequests.has(live)) return null;
    // Held speech waits, within a bound, for the call to take it rather than being cut off unsaid.
    // That wait and the notice's share one cap, so a stop never waits longer for speech in total.
    const speechWaitStartedAt = Date.now();
    // A stopping bridge gives the router none of a shell call's transcript, so a reply already
    // followed could only be judged unheard and offered again, even while this waits for the call.
    // A held reply spoken from here on is not followed either (#speakOwedReply): speech attributed
    // to its own append is watched instead, and it is reported rather than repeated.
    this.#delegation.stopFollowingReplies();
    const replies = new HeldReplyWatch(live, this.#owedSpeech.countOwed(this.#shellCall));
    this.#stopReplies = replies;
    await this.#whenCallTakesSpeech(live);
    this.#owedSpeech.flush();
    this.#owedSpeech.clear();
    this.#stopReplies = null;
    const outcome = await reportShellNotice(live, shellDispositionNotice(notices, "stop"), true, speechWaitStartedAt, replies.finish());
    if (!outcome.confirmed) {
      this.#emit({
        level: "warn", src: "voice", kind: "voice.shutdown-notice-unconfirmed",
        msg: "The closing notice, a request refusal or a held reply could not be confirmed by the voice transcript.", data: outcome.unconfirmed,
      });
    }
    return outcome;
  }

  /**
   * Waits until `live` can take an append, it ends, or {@link SHELL_STOP_WRITABLE_WAIT_MS} passes,
   * so a stop does not hang up on speech it owes a call whose transport is briefly refusing.
   */
  async #whenCallTakesSpeech(live: LiveVoiceSession): Promise<void> {
    const deadline = Date.now() + SHELL_STOP_WRITABLE_WAIT_MS;
    while (!live.canAppend && this.#live === live && Date.now() < deadline) {
      await new Promise<void>((resolve) => { setTimeout(resolve, OWED_SPEECH_RETRY_MS); });
    }
  }

  /** Verify with the runner this bridge owns, so shutdown also stops the ownership probe. */
  #validateInbox(path: string): Promise<number> {
    return this.#opts.validateSessionSocket?.(path) ?? validateSessionSocket(path, { runCommand: this.#commands.run });
  }

  /** A failed use invalidates the stored report, not just this one attempted delivery. */
  async #checkInbox(path: string): Promise<number> {
    const sequence = this.#sessionReports.sequence(path);
    try { return await this.#validateInbox(path); }
    catch (error) {
      if (this.#sessionReports.sequence(path) === sequence) this.#sessionReports.dropReports(path);
      throw error;
    }
  }

  /** The surface contract's published state, with its run and revision. */
  get stateStore(): BridgeStateStore {
    return this.#stateStore;
  }

  /**
   * Binds an already-resolved session (CLI `--session` path). `context.surfaceId` is given when a
   * surface commanded the bind: the event then names that surface and omits the socket path.
   */
  bindSession(session: BoundSession, context?: { readonly surfaceId?: string; readonly moduleReported?: boolean; readonly listingBased?: boolean; readonly acceptingRing?: boolean }): void {
    const acceptingRing = context?.acceptingRing === true && this.#ringTarget?.session === session && this.#callPhase() === "idle";
    if (!acceptingRing && this.#shell !== null && this.#shellBindingReserved()) throw new Error("A shell session is in a call; hang it up before binding another session.");
    this.#sayNotices.clear();
    this.#dropped = null;
    const sameSession = this.#adapter?.session.sessionId === session.sessionId && session.sessionId !== null;
    // The previous adapter stops reporting first: its late hooks and claims name a binding the
    // router has finished with. It stays open until the router has ended its requests, so a request
    // it still holds for its plugin is withdrawn from that session (never from the new one), and
    // one it already handed over is known to be there. Then it closes, and a permission it holds
    // goes to its own terminal.
    const previous = this.#shell ?? this.#adapter;
    this.#shell = null;
    this.#shellStartLink = null;
    this.#shellEndNotice = undefined;
    this.#shellDrop = null;
    this.#unsubscribeAdapter?.();
    this.#unsubscribeAdapter = null;
    // The page that accepts a deferred ring adopts its placement and call identity in this turn.
    if (!acceptingRing) this.#lapseRingForBindingChange();
    const adapter = new ClaudeCodeAdapter({
      session,
      moduleReported: context?.moduleReported === true || (session.sessionId !== null && this.#sessionReports.get(session.sessionId) !== null),
      watchPresence: (socketPath, onChange) => watchSessionPresence(socketPath, onChange, this.#opts.presence ?? {}),
      relocate: (sessionId) => this.#lookUpSession(sessionId, context?.listingBased === true),
      postToInbox: async (bound, text, signal) => {
        if (await this.#socketValidationSupported()) await this.#checkInbox(bound.socketPath);
        const canWrite = (): boolean => {
          const id = bound.sessionId;
          const current = id === null ? null : this.#sessionReports.get(id);
          return id === null || (!this.#sessionReports.isRetired(id) &&
            (current === null || (current.socketPath === bound.socketPath && current.token === bound.token)));
        };
        if (!canWrite()) throw new Error("This session is no longer using that inbox.");
        return postToSession(bound, text, { canWrite, signal });
      },
      sendInterrupt: (capability) => sendEscape(capability, { runCommand: this.#commands.run }),
      emit: this.#emit,
      userName: () => this.#delegation.callUserName(),
      replyToken: () => this.#replyTokens.current,
      requestInScope: () => this.#delegation.requestInScope(),
    });
    this.#bindingGeneration += 1;
    this.#adapter = adapter;
    this.#unsubscribeAdapter = adapter.events.subscribe((event) => {
      this.#onAgentEvent(event);
    });
    // The session the call moves from goes by the name surfaces already show for it.
    this.#delegation.onSessionBound({ sameSession, previous: previous === null ? null : { label: previous.describe().session.label, adapter: previous } });
    previous?.close();
    this.#mailbox?.retireInvalidInvitation();
    // The previous session's token dies with its binding; a call still live gets a fresh one for
    // the newly bound session, which its plugin or its next spoken request hands over. Binding the
    // same session again (a resume in a new process, a repeated bind) keeps the token: that
    // conversation already holds it, so a fresh one would only refuse its next reply.
    if (!sameSession) {
      this.#replyTokens.retire();
      if (this.#live !== null) this.#replyTokens.begin();
    }
    this.#emit({
      level: "info",
      src: "bridge",
      kind: "session.bound",
      ...(context === undefined
        ? {
            msg: `bound to ${session.label} (${session.socketPath}, interrupt=${session.interrupt.kind})`,
            data: { label: session.label, socketPath: session.socketPath, interrupt: session.interrupt.kind },
          }
        : {
            msg: `bound to ${session.label} (interrupt=${session.interrupt.kind})`,
            ...optional({ ids: context.surfaceId === undefined ? undefined : { surface: context.surfaceId } }),
            data: { label: session.label, interrupt: session.interrupt.kind },
          }),
    });
    this.#publishStatus();
  }

  /** The bound session as its adapter knows it now (its id adopted from a hook, if need be). */
  get boundSession(): BoundSession | null {
    const session = this.#adapter?.session ?? null;
    return session?.sessionId && this.#sessionReports.isRetired(session.sessionId) ? null : session;
  }

  /** Records a startup inbox for the first matching ring, subject to subsequent binding changes. */
  prepareRingStartup(session: BoundSession, listingBased: boolean): void {
    const generation = this.#bindingGeneration;
    this.#ringStartupSession = { session, listingBased, current: () => this.#bindingGeneration === generation };
  }

  /** Binds a fresh shell identity only while no call is up or starting. */
  startShellSession(id: string, signal?: AbortSignal): Promise<boolean> {
    return this.#choosingSession(() => {
      if (signal?.aborted === true || this.#stopping) return false;
      if (this.#startedShellSessions.has(id)) return true;
      if (this.#shellBindingReserved()) return false;
      this.#bindShell(id);
      return true;
    });
  }

  /** On a reused bridge, publish the new binding only when its join link is ready. */
  async startShellWithInvitation(id: string, user: string | null, disconnected: AbortSignal): Promise<{ link: string | null } | null> {
    const isDisconnected = (): boolean => disconnected.aborted;
    if (isDisconnected() || this.#stopping) return null;
    const cached = this.#shellStartResult(id);
    if (cached !== null) return cached;
    if (this.#startedShellSessions.has(id) || this.#shellBindingReserved()) return null;
    const generation = this.#bindingGeneration;
    const signal = AbortSignal.any([disconnected, AbortSignal.timeout(15_000)]);
    const checkBinding = (): void => {
      signal.throwIfAborted();
      if (this.#stopping || generation !== this.#bindingGeneration || this.#shellBindingReserved()) {
        throw new CommandRefusal("not-allowed-now", "The call or binding changed while preparing the shell invitation.");
      }
    };

    if (this.#mailbox === null) {
      return this.#choosingSession(() => {
        if (isDisconnected()) return null;
        const committed = this.#shellStartResult(id);
        if (committed !== null) return committed;
        checkBinding();
        this.#bindShell(id);
        this.#shellStartLink = { link: null, mailboxId: null };
        return { link: null };
      });
    }
    try {
      const invitation = await this.#mintRemoteLink(user,
        () => this.#bindingGeneration === generation + 1 && this.#shell?.matches(id) === true,
        signal,
        (install) => this.#choosingSession(() => {
          checkBinding();
          const minted = install(() => { this.#bindShell(id, false); });
          this.#shellStartLink = { link: minted.link, mailboxId: minted.id };
          return minted;
        }),
      );
      return { link: invitation.link };
    } catch (err) {
      if (isDisconnected()) return null;
      const committed = this.#shellStartResult(id);
      if (committed !== null) return committed;
      throw err;
    }
  }

  #shellStartResult(id: string): { link: string | null } | null {
    const cached = this.#shellStartLink;
    if (this.#shell?.matches(id) !== true || cached === null) return null;
    if (cached.mailboxId !== null && this.#mailbox?.status().pending?.id !== cached.mailboxId) return null;
    return { link: cached.link };
  }

  #bindShell(id: string, publish = true): void {
    this.#lapseRingForBindingChange();
    this.#shellDrop = null;
    this.#shellEndNotice = undefined;
    this.#shellStartLink = null;
    const previous = this.#shell ?? this.#adapter;
    const label = previous?.describe().session.label ?? "";
    this.#unsubscribeAdapter?.();
    this.#unsubscribeAdapter = null;
    this.#delegation.onSessionBound({ sameSession: false, previous: previous === null ? null : { label, adapter: previous } });
    this.#shell?.close();
    this.#adapter?.close();
    this.#adapter = null;
    this.#shell = new ShellAgentAdapter(id, this.#shellCaptures);
    this.#startedShellSessions.add(id);
    this.#unsubscribeAdapter = this.#shell.events.subscribe((event) => { this.#onAgentEvent(event); });
    this.#bindingGeneration += 1;
    this.#replyTokens.retire();
    if (publish) {
      this.#mailbox?.retireInvalidInvitation();
      this.#publishStatus();
    }
  }

  /**
   * Ends a shell session and answers what its caller was told, or null when `id` is not the bound
   * session. Replies the call is still owed are spoken before the notice, and both stay owed to
   * that call while it can still take them. A disconnected phone cannot resume a closed session.
   */
  endShellSession(id: string, signal?: AbortSignal): Promise<ShellEndCallerNotice | null> {
    return this.#choosingSession(() => {
      if (signal?.aborted === true || this.#stopping) return null;
      if (this.#endedShellSessions.has(id)) return this.#shellEndCallerNotice();
      if (this.#shell?.matches(id) !== true) return null;
      this.#lapseRingForBindingChange();
      const previous = this.#shell;
      // A binding that ended can finish opening its own call or a committed handover.
      // Other starts cannot replace the call that held it.
      const setups = this.#setups.filter((setup) => setup.cancellation === undefined);
      const pinned = setups.find((setup) => setup.handover !== undefined) ?? (this.#live === null ? setups[0] : undefined);
      const call = this.#shellCall ?? pinned?.handover;
      // A reply the bridge holds will still be spoken, so its request is not reported as lost.
      this.#owedSpeech.flush();
      this.#owedSpeech.settleAll(call);
      this.#unsubscribeAdapter?.();
      this.#unsubscribeAdapter = null;
      const notices = this.#delegation.settleDelivery(previous.deliveryPolicy, call, "session-ended");
      if (call !== undefined) this.#shellEndNotice = { call, notices };
      for (const setup of setups) {
        if (setup === pinned) continue;
        setup.cancellation ??= new CallSetupCancelledError();
        setup.releasePreparation();
      }
      this.#shellStartLink = null;
      this.#endedShellSessions.add(id);
      this.#bindingGeneration += 1;
      previous.close();
      this.#finishPhoneRejoin("terminal", "ended");
      if (this.#live !== null && !this.#closeRequests.has(this.#live)) this.#tellShellSessionEnded(this.#live, this.#shellCall);
      this.#mailbox?.retireInvalidInvitation();
      this.#replyTokens.retire();
      const told = this.#shellEndCallerNotice();
      this.#publishStatus();
      return told;
    });
  }

  /** What the ended session's caller has been told so far. */
  #shellEndCallerNotice(): ShellEndCallerNotice {
    const pending = this.#shellEndNotice;
    if (pending === undefined) return SHELL_END_NO_NOTICE;
    return pending.attemptedOn === undefined || this.#owedSpeech.owes(pending.call) ? SAY_HELD_FOR_CALL_OUTCOME : SHELL_END_HANDED_TO_CALL;
  }

  /** Retries a held session-end notice on its own call; true while it is still waiting there. */
  #retryShellEndNotice(): boolean {
    const pending = this.#shellEndNotice;
    const live = this.#live;
    if (pending === undefined || live === null || this.#stopping || pending.call !== this.#shellCall || this.#closeRequests.has(live)) return false;
    this.#tellShellSessionEnded(live, pending.call);
    return pending.attemptedOn !== live;
  }

  #tellShellSessionEnded(live: LiveVoiceSession, call: symbol | undefined): void {
    if (this.#stopping || call === undefined) return;
    const pending = this.#shellEndNotice ??= { call, notices: [] };
    if (pending.call !== call || pending.attemptedOn === live) return;
    // Held replies were spoken for requests the notice does not list, and go first.
    const attempt = this.#owedSpeech.owes(call) ? null : reportShellNotice(live, shellDispositionNotice(pending.notices, "end"));
    if (attempt === null) {
      // Held for this call: retried until it takes the notice, and warned about once.
      if (pending.heldReported !== true) this.#warnShellEndNotice();
      pending.heldReported = true;
      this.#owedSpeech.retrySoon();
      return;
    }
    pending.attemptedOn = live;
    this.#noteWaiting();
    void attempt.then(({ confirmed }) => {
      if (!confirmed) this.#warnShellEndNotice();
      else if (this.#shellEndNotice === pending && pending.attemptedOn === live) {
        // Keep the marker for this media session, but never repeat confirmed dispositions.
        this.#shellEndNotice = { call, notices: [], attemptedOn: live };
      }
    });
  }

  #warnShellEndNotice(): void {
    this.#emit({
      level: "warn", src: "voice", kind: "voice.shell-end-notice-unconfirmed",
      msg: "A shell session end notice or request refusal could not be confirmed by the voice transcript.", data: {},
    });
  }

  #shellBindingReserved(): boolean {
    return this.#callPhase() !== "idle" || this.#callUpOrPlaced();
  }

  async #mintShellInvitation(id: string, user: string | null, signal: AbortSignal): Promise<{ link: string } | "unconfigured" | null> {
    const generation = this.#bindingGeneration;
    const current = (): boolean => this.#bindingGeneration === generation && this.#shell?.matches(id) === true;
    if (!current() || signal.aborted || this.#stopping) return null;
    if (this.#mailbox === null) return "unconfigured";
    return this.#mintRemoteLink(user, current, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
  }

  /** Releases an owned startup only if no call has acquired the bridge. */
  abandonStartup(id: string): boolean {
    if (this.#stopping || this.#startupUsed || this.#adapter !== null ||
        (this.#shell !== null && this.#shell.id !== id)) return false;
    if (this.#shellBindingReserved()) {
      this.#startupAbandoned = id;
      return false;
    }
    this.#startupAbandoned = null;
    this.#stopping = true;
    return true;
  }

  /** Reserves a deliverable item from the currently bound shell session. */
  listenShell(...args: Parameters<ShellAgentAdapter["listen"]>): Promise<ListenResult> {
    return (!this.#stopping ? this.#shell?.listen(...args) : undefined) ?? Promise.resolve({ outcome: "wrong-session" });
  }

  shellStatus(): { id: string; waiting: boolean; queued: number } | null {
    const shell = this.#shell;
    return shell === null ? null : { id: shell.id, waiting: shell.waiting, queued: shell.queuedCount };
  }

  /**
   * Records the call's mute state and mutes or unmutes at the voice model; false when no call is
   * up. The page holding the microphone is what keeps audio from leaving the device: a change
   * from the terminal reaches it through the state this publishes (the laptop page's surface
   * socket, the phone's mailbox status), and a change pressed on a page is reported here, so the
   * band, the laptop page and the phone show one mute state. Muting at the model as well covers
   * the moment before the page has caught up.
   */
  setMuted(muted: boolean): boolean {
    if (this.#live === null) return false;
    this.#recordMute(muted);
    return true;
  }

  /**
   * Records the call's mute and mirrors it to the live session, if one is open yet; a mute
   * recorded while the call connects is applied when its session opens. The record always holds:
   * the device holding the mic has already acted on it, so a failure to mirror it to the voice
   * model is logged, never undone.
   */
  #recordMute(muted: boolean): void {
    this.#muted = muted;
    const live = this.#live;
    if (live !== null) this.#mirrorMute(live, muted);
    this.#publishStatus();
  }

  /**
   * The voice model's input follows the bridge's record of the mute: it is muted or unmuted at
   * GPT-Live when the bridge records the change, not before. A device that unmutes acts on its
   * mic at once, but the model hears the user only once that unmute has synced to the bridge.
   */
  #mirrorMute(live: LiveVoiceSession, muted: boolean): void {
    try {
      if (muted) live.mute();
      else live.unmute();
    } catch (err) {
      const error = errorMessage(err);
      this.#emit({
        level: "warn",
        src: "voice",
        kind: "voice.mute-failed",
        msg: `could not ${muted ? "mute" : "unmute"} at the voice model: ${error}`,
        ids: { call: live.sessionId },
        data: { muted, error },
      });
    }
  }

  /**
   * Hangs up the live call. With a client id, only the page that owns the call may end it: a
   * hang-up from a page that no longer owns it (its unload arriving after a reload's new call
   * started) is ignored. Without one, the terminal ends whatever call is live, unless `cause`
   * says the bridge is ending it on its own.
   */
  async endVoice(clientId: string | null = null, cause?: BridgeHangUpCause): Promise<boolean> {
    const live = this.#live;
    if (live === null) return false;
    if (clientId !== null && this.#callOwner !== null && this.#callOwner !== clientId) {
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "call.hang-up-ignored",
        msg: "ignoring a hang-up from a page that no longer holds the call",
        ids: { surface: clientId },
        data: {},
      });
      return false;
    }
    await this.#hangUpLive(live, cause ?? (clientId === null ? "terminal" : "page"));
    return true;
  }

  /** Ends `live`, notifying surfaces if answered. A replacement preserves its own mailbox disposition. */
  async #hangUpLive(live: LiveVoiceSession, by: HangUpSource | BridgeHangUpCause, request: CloseRequest = by): Promise<void> {
    this.#broadcastCallEnding(live, by);
    this.#recordCallEnding(by);
    await this.#closeLive(live, request);
  }

  #broadcastCallEnding(live: LiveVoiceSession, by: CallEndedBy): void {
    // An unwritten answer has no media holder, and an ending event can close a waiting tab.
    if (this.#awaitingAnswer?.live !== live) this.#broadcast({ kind: "call.ended", by });
  }

  #recordCallEnding(by: HangUpSource | BridgeHangUpCause): void {
    this.#emit({
      level: "info",
      src: "bridge",
      kind: "call.ended",
      msg: HANG_UP_MESSAGES[by],
      data: { by },
    });
  }

  /**
   * `live` is closing before its answer was written: the answer can no longer open a call, so its
   * transport is told and a page replaying the start is refused instead of given a dead session.
   * Runs after the close is recorded, so the transport's abandonment finds nothing left to close.
   */
  #voidUnwrittenAnswer(live: LiveVoiceSession): void {
    const awaiting = this.#awaitingAnswer;
    if (awaiting?.live !== live) return;
    // The session stays unanswered (and `connecting`) until it has closed; it is voided once.
    this.#awaitingAnswer = { live, voidAnswer: () => undefined };
    awaiting.voidAnswer();
  }

  /**
   * Closes `live` because of `request`, showing the call as `ending` until it has. The request is
   * remembered until the session ends, however long after this returns; the first one stands.
   */
  async #closeLive(live: LiveVoiceSession, request: CloseRequest): Promise<void> {
    if (!this.#closeRequests.has(live)) this.#closeRequests.set(live, request);
    this.#voidUnwrittenAnswer(live);
    this.#closing += 1;
    this.#publishState();
    try {
      await live.close();
      this.#liveFinalizers.get(live)?.();
    } finally {
      this.#closing -= 1;
      this.#publishState();
    }
  }

  /**
   * Hangs up because the voice agent spoke the hang-up phrase at the user's request (the router
   * waits for the phrase to finish playing first). Like the terminal's Disconnect it ends
   * whichever call is live: a laptop page is told why so it can show itself as finished, and a
   * phone sees the session close on its data channel.
   */
  async #endVoiceForAgent(): Promise<void> {
    if (this.#finishPhoneRejoin("agent", "ended")) return;
    const live = this.#live;
    if (live === null) return;
    this.#cancelSetups();
    this.#broadcastCallEnding(live, "agent");
    this.#emit({
      level: "info",
      src: "bridge",
      kind: "call.ended",
      msg: "voice session ended by the voice agent at the user's request",
      data: { by: "agent" },
    });
    await this.#closeLive(live, "agent");
  }

  /** Who holds the live call: nobody, a laptop page (or the terminal), or a phone via the mailbox. */
  #liveCall(): LiveCall {
    if (this.#live === null) return "none";
    return this.#callOwner?.startsWith(MAILBOX_OWNER_PREFIX) === true ? "phone" : "laptop";
  }

  /**
   * Closes the laptop session once the call is committed to the phone. The move is reported when
   * the phone takes ownership, since its sideband can still drop while the laptop is closing.
   *
   * The laptop's voice model is muted first, so from the commit only the phone's hears the user
   * (the phone unmutes on the same commit). What the laptop's model still hands off while it
   * closes was heard before the commit, when the phone's microphone was silent, so it is still
   * routed: each spoken request reaches the agent once.
   */
  async #moveCallToPhone(): Promise<void> {
    const live = this.#live;
    if (live === null || this.#liveCall() !== "laptop") return;
    if (this.#closeRequests.has(live)) {
      await live.close();
      return;
    }
    this.#mirrorMute(live, true);
    await this.#closeLive(live, "moved-to-phone");
  }

  /**
   * The page owning the call lost its last surface socket. A reload or a brief network blip
   * reconnects within moments, so the call is only hung up after a grace period. A start whose
   * answer is still unwritten is not governed here: its own command response abandons it (see
   * `abandonResponse`), after the connection's reconnect window.
   */
  #pageGone(clientId: string): void {
    if (this.#shutdownStarted || clientId.startsWith(MAILBOX_OWNER_PREFIX)) return;
    if (this.#live === null || this.#awaitingAnswer?.live === this.#live || this.#callOwner !== clientId) return;
    this.#clearOwnerGoneTimer();
    this.#ownerGoneTimer = unrefTimer(() => {
      this.#ownerGoneTimer = null;
      // A session already closing has its ending recorded.
      if (this.#live === null || this.#callOwner !== clientId || this.#pagePresent(clientId) || this.#closeRequests.has(this.#live)) return;
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "call.page-gone",
        msg: "the page holding the call is gone; hanging up",
        ids: { surface: clientId },
        data: {},
      });
      void this.endVoice(null, "page-lost");
    }, PAGE_GONE_GRACE_MS);
  }

  #recordLostSetup(clientId: string, providerId?: string): void {
    const ids = { surface: clientId, ...optional({ call: providerId }) };
    this.#emit({
      level: "info",
      src: "bridge",
      kind: "call.page-gone",
      msg: "the page connection starting the call is gone; cancelling setup",
      ids,
      data: {},
    }, false);
    // Only the departed page owns this setup. Other pages may still be preparing their offers.
    this.#emit({ level: "info", src: "bridge", kind: "call.ended", msg: "call setup ended because its page was lost",
      ids, data: { by: "page-lost" } }, false);
  }

  /** Whether the page holds a surface socket. */
  #pagePresent(clientId: string): boolean {
    return this.#surfaces.hasSurface(clientId);
  }

  #pageBack(clientId: string): void {
    if (clientId.startsWith(MAILBOX_OWNER_PREFIX)) return;
    if (this.#callOwner === clientId) this.#clearOwnerGoneTimer();
  }

  #clearOwnerGoneTimer(): void {
    this.#ownerGoneTimer?.();
    this.#ownerGoneTimer = null;
  }

  /**
   * Starts the call a page (or a phone, through the mailbox) asked for: exchanges its SDP offer
   * for a GPT-Live session addressed to the call's user, and wires the session's events.
   *
   * A start that arrives while another call is still being set up (a page reloaded mid-connect,
   * two tabs, a phone racing the laptop) waits for that set-up to finish and then replaces its
   * call, exactly as a start after it would. An ended shell binding stays with the call that
   * acquired it until it ends, including a committed phone handover.
   *
   * The new call starts unmuted: a mute recorded from the request on is kept and applied when its
   * session opens. A hang-up before the set-up finishes cancels it ({@link CallSetupCancelledError}).
   */
  async createVoiceSession(call: VoiceCallRequest & { readonly standbyCues?: boolean }, response?: CommandResponse): Promise<{ sdpAnswer: string; sessionId: string }> {
    if (response?.signal.aborted === true) throw new CallSetupCancelledError(PAGE_LOST_SETUP_MESSAGE);
    if (this.#stopping) throw new BridgeStoppingError();
    if (this.#shell?.closed === true) throw new CallSetupCancelledError("The shell session ended. Hang up its call before starting another.");
    if (this.#finishPhoneRejoin("ended-from-laptop", "continued")) await Promise.resolve();
    const reservation = this.#reserveVoiceSession({ ...call, standbyCues: response?.standbyCues ?? call.standbyCues ?? false }, undefined, response === undefined ? undefined : () => { response.abort(); });
    if (response === undefined) return reservation.start();
    // The transport keeps this signal alive until it finishes writing the answer.
    const cancel = reservation.abandonResponse;
    response.signal.addEventListener("abort", cancel, { once: true });
    void response.written.then((written) => {
      response.signal.removeEventListener("abort", cancel);
      if (written) reservation.answerWritten();
    });
    try {
      return await reservation.start();
    } catch (error) {
      response.signal.removeEventListener("abort", cancel);
      throw error;
    }
  }

  /**
   * Claims a starting call before any asynchronous preparation. Every caller uses the same
   * setup list, so session choice, published phase and hang-up all see the claim immediately.
   * Releasing only this setup lets failed or expired storage work finish harmlessly later.
   * A successful start transfers ownership to the live call. Preparation can no longer release it,
   * but an unanswered command can still close the exact session its setup promoted.
   */
  #reserveVoiceSession(call: VoiceCallRequest & { readonly standbyCues: boolean }, mailboxId?: string, voidAnswer?: () => void, deadline?: AbortSignal, rejoining = false): {
    readonly start: (commit?: (moving: boolean) => void, publishStagedAnswer?: StagedAnswerPublisher) => Promise<{ sdpAnswer: string; sessionId: string }>;
    readonly cancellation: AbortSignal;
    readonly release: (reason?: Error) => void;
    readonly abandonResponse: () => void;
    readonly answerWritten: () => void;
  } {
    if (this.#stopping) throw new BridgeStoppingError();
    if (this.#shell?.closed === true) throw new CallSetupCancelledError();
    let ready: () => void = () => undefined;
    const prepared = new Promise<void>((resolve) => { ready = resolve; });
    const controller = new AbortController();
    const setup: CallSetup = {
      clientId: call.clientId,
      reservedLaptop: deadline !== undefined && this.#liveCall() === "laptop" ? this.#live : null,
      handover: undefined,
      closingLaptop: false,
      rejoining,
      hasResponseLifetime: voidAnswer !== undefined,
      voidAnswer: voidAnswer ?? (() => undefined),
      voiceSignal: controller.signal,
      releasePreparation: (reason) => { ready(); controller.abort(reason); },
    };
    this.#setups.push(setup);
    // Queue at acceptance, not after storage: later starts keep their existing request order.
    // Release wakes a cancelled setup so failed preparation cannot hold every later call.
    let opened = false;
    let commit: ((moving: boolean) => void) | undefined;
    let publishStagedAnswer: StagedAnswerPublisher | undefined;
    const started = this.#callSetups.run(async () => {
      await prepared;
      const result = await this.#startVoiceSession(call, setup, mailboxId, commit, publishStagedAnswer);
      opened = true;
      return result;
    });
    // Preparation claims a starting call but leaves an existing laptop call's mute and
    // placement alone: storage may fail before a hand-over is possible.
    this.#publishState();
    const expire = (): void => { release(new DOMException("Phone call setup timed out.", "TimeoutError")); };
    const release = (reason?: Error): void => {
      deadline?.removeEventListener("abort", expire);
      // Preparation no longer owns cancellation once its voice start succeeded.
      if (opened) return;
      setup.cancellation ??= reason instanceof CallSetupCancelledError ? reason : new CallSetupCancelledError();
      this.#forgetSetup(setup);
      setup.releasePreparation(reason);
      this.#publishState();
    };
    deadline?.addEventListener("abort", expire, { once: true });
    if (deadline?.aborted === true) expire();
    let requested = false;
    return {
      start: async (commitInvitation, publish) => {
        if (setup.cancellation !== undefined) throw setup.cancellation;
        if (!requested) {
          requested = true;
          publishStagedAnswer = publish;
          commit = (moving) => {
            // Closing the laptop commits the move. Only explicit cancellation may interrupt it.
            deadline?.removeEventListener("abort", expire);
            commitInvitation?.(moving);
          };
          // A phone takes over a laptop's call state only once it commits (see #openVoiceSession).
          if (deadline === undefined) {
            this.#prepareCallState();
            this.#publishStatus();
          }
          ready();
        }
        if (deadline === undefined) return started;
        // Expiry must answer and release this reservation even if the preceding create stalls.
        let abort: () => void = () => undefined;
        const cancelled = new Promise<never>((_resolve, reject) => {
          abort = () => { reject(setup.cancellation ?? new CallSetupCancelledError()); };
          setup.voiceSignal.addEventListener("abort", abort, { once: true });
        });
        try {
          return await Promise.race([started, cancelled]);
        } finally {
          setup.voiceSignal.removeEventListener("abort", abort);
        }
      },
      cancellation: controller.signal,
      release,
      answerWritten: () => {
        const live = setup.promoted;
        if (live === undefined || this.#live !== live || this.#closeRequests.has(live)) return;
        this.#awaitingAnswer = null;
        this.#publishStatus();
      },
      abandonResponse: () => {
        const live = setup.promoted;
        if (live !== undefined) {
          if (this.#live !== live || this.#closeRequests.has(live)) return;
          // Shared state reflects the close. There is no media holder to notify, and a
          // call-ended event could interrupt another page that is still preparing an offer.
          if (call.clientId !== null) this.#recordLostSetup(call.clientId, live.sessionId);
          void this.#closeLive(live, "page-lost");
        } else if (setup.cancellation === undefined) {
          release(new CallSetupCancelledError(PAGE_LOST_SETUP_MESSAGE));
          if (call.clientId !== null) this.#recordLostSetup(call.clientId);
        }
      },
    };
  }

  /** Gives a new call its own mute state, placement and identity. */
  #prepareCallState(): void {
    this.#muted = false;
    // A page starting a call takes up the placement waiting for one, under its id.
    this.#callId = this.#placement?.status === "waiting" ? this.#placement.id : this.#mintCallId();
    this.#clearCallNotices();
  }

  /** One call set-up; never runs concurrently with another (see {@link createVoiceSession}). */
  async #startVoiceSession(
    call: VoiceCallRequest & { readonly standbyCues: boolean },
    setup: CallSetup,
    mailboxId: string | undefined,
    commit: ((moving: boolean) => void) | undefined,
    publishStagedAnswer: StagedAnswerPublisher | undefined,
  ): Promise<{ sdpAnswer: string; sessionId: string }> {
    try {
      return await this.#openVoiceSession(call, setup, mailboxId !== undefined, commit, publishStagedAnswer);
    } catch (err) {
      const provider = err instanceof OpenAiCreateError ? err : undefined;
      const status = provider?.status ?? null;
      // Read .env again on the next call after OpenAI refuses the key or project.
      if (status === 401 || status === 403) this.#voiceSettingsRefused = true;
      const cancellation = setupCancellation(setup);
      if (cancellation !== undefined) throw cancellation;
      if (this.#stopping) throw new BridgeStoppingError();
      if (err instanceof VoiceUnavailableError) throw err;
      const detail = provider?.detail;
      const hint = startFailureHint(detail?.code);
      const failure = provider === undefined ? "the bridge could not start the call" : "the call could not start at OpenAI";
      const http = status === null ? "" : " (HTTP " + String(status) + ")";
      this.#emit({
        level: "error",
        src: "voice",
        kind: "voice.start-failed",
        msg: failure + http + (hint === undefined ? "" : ". " + hint),
        ids: {
          ...optional({ surface: call.clientId, mailbox: mailboxId }, true),
        },
        data: { status, ...optional({ detail }) },
      });
      throw err;
    } finally {
      this.#forgetSetup(setup);
      this.#publishState();
    }
  }

  #forgetSetup(setup: CallSetup): void {
    const index = this.#setups.indexOf(setup);
    if (index !== -1) this.#setups.splice(index, 1);
  }

  /** Marks call set-ups cancelled; each closes its session as soon as it opens. A spoken hang-up stops only phone set-ups, to preserve playout. */
  #cancelSetups({ phoneOnly = false }: { readonly phoneOnly?: boolean } = {}): void {
    for (const setup of this.#setups) {
      if (phoneOnly && setup.clientId?.startsWith(MAILBOX_OWNER_PREFIX) !== true) continue;
      setup.cancellation ??= new CallSetupCancelledError();
      setup.releasePreparation();
    }
    this.#publishState();
  }

  async #openVoiceSession(
    call: VoiceCallRequest & { readonly standbyCues: boolean },
    setup: CallSetup,
    isPhone: boolean,
    commit: ((moving: boolean) => void) | undefined,
    publishStagedAnswer: StagedAnswerPublisher | undefined,
  ): Promise<{ sdpAnswer: string; sessionId: string }> {
    const { sdpOffer, clientId, userName } = call;
    const standbyEnabled = this.#opts.config.standbyEnabled && call.standbyCues;
    if (setup.cancellation !== undefined) throw setup.cancellation;
    if (setup.rejoining && this.#live !== null) {
      await this.#closeLive(this.#live, "phone-rejoining");
    }
    if (setup.rejoining && this.#detachedPhoneClose !== null) await this.#detachedPhoneClose;
    // A start that replaces a live call keeps the settings that call holds.
    const missing = this.#live === null && !setup.rejoining ? this.#voiceMissingAfterReread() : this.#voiceMissing();
    const apiKey = this.#voiceSettings.openaiApiKey;
    if (apiKey === null || apiKey === "") throw new VoiceUnavailableError(cantCallMessage(missing));
    const holder = this.#liveCall();
    const movingToPhone = isPhone && holder === "laptop";
    if (isPhone && holder === "phone") throw new Error("Another phone holds the call.");
    if (movingToPhone && setup.reservedLaptop !== null && this.#live !== setup.reservedLaptop) {
      throw new Error("The laptop call changed while preparing the phone call.");
    }
    if (isPhone && !setup.rejoining && !movingToPhone && this.#pendingCall() === setup) {
      this.#prepareCallState();
      this.#publishStatus();
    }
    if (this.#live !== null && !movingToPhone) {
      this.#emit({ level: "info", src: "bridge", kind: "call.replaced", msg: "closing previous voice session", data: {} });
      await this.#closeLive(this.#live, "replaced");
      this.#live = null;
      this.#awaitingAnswer = null;
    }
    const beforeCreate = setupCancellation(setup);
    if (beforeCreate !== undefined) throw beforeCreate;
    const bound = this.boundSession;
    const createStartedAt = Date.now();
    // Initial instructions reach both laptop and phone before the caller's first words.
    const startsNewShellConversation = this.#shell !== null && !movingToPhone && this.#shellDrop?.owner !== clientId;
    const workBrief = startsNewShellConversation ? null : this.#delegation.workBrief();
    const instructions = buildInstructions({
      userName,
      sessionLabel: this.#shell?.describe().session.label ?? bound?.label ?? "Claude Code",
      cwd: bound?.cwd ?? null,
      workBrief,
    }, (this.#shell ?? this.#adapter)?.phrases ?? claudePhrasebook);
    const create = new AbortController();
    this.#creatingVoice = create;
    // A phone's set-up ends at its own deadline or a spoken hang-up, even mid-create.
    const abortCreate = (): void => { create.abort(setup.voiceSignal.reason); };
    if (isPhone) setup.voiceSignal.addEventListener("abort", abortCreate, { once: true });
    const cancelDeadline = unrefTimer(() => { create.abort(new VoiceCreateTimeoutError()); }, VOICE_CREATE_DEADLINE_MS);
    const projectId = this.#voiceSettings.openaiProjectId;
    const live = await LiveVoiceSession.create({
      apiKey,
      projectId,
      model: this.#opts.config.liveModel,
      voice: this.#opts.config.voice,
      instructions,
      sdpOffer,
      ...(standbyEnabled ? { standby: { idleTimeoutS: STANDBY_IDLE_TIMEOUT_S } } : {}),
      onCreateRetry: (retry) => {
        this.#emit({
          level: "warn",
          src: "voice",
          kind: "voice.create-retry",
          msg: `OpenAI is limiting requests (429); trying again in ${String(retry.delayMs / 1000)} s (retry ${String(retry.attempt)} of ${String(retry.of)})`,
          ids: optional({ surface: clientId }, true),
          data: { attempt: retry.attempt, of: retry.of, delayMs: retry.delayMs },
        });
      },
    }, this.#opts.liveSessionDeps, create.signal).catch((err: unknown) => {
      const cause: unknown = create.signal.reason;
      if (cause instanceof VoiceCreateTimeoutError) throw cause;
      throw err;
    }).finally(() => {
      cancelDeadline();
      setup.voiceSignal.removeEventListener("abort", abortCreate);
      this.#creatingVoice = null;
    });
    let movedToPhone = false;
    const outgoingOwner = movingToPhone ? this.#callOwner : null;
    if (isPhone) {
      // Conversation the phone's model reports before it owns the call is held, not routed.
      live.stageConversation();
      live.on("stagedConversationDropped", (dropped) => {
        this.#emit({
          level: "warn",
          src: "voice",
          kind: "voice.staged-dropped",
          msg: `voice session ${live.sessionId}: ${String(dropped.delegations)} delegation(s) and ${String(dropped.transcriptDeltas)} transcript delta(s) held during the phone setup were not delivered`,
          ids: { call: live.sessionId },
          data: dropped,
        });
      });
    }
    if (isPhone && setupCancellation(setup) === undefined) {
      // The laptop keeps the call until the phone's own media is confirmed; any failure here
      // leaves the laptop call as it was.
      try {
        await live.waitForSideband(setup.voiceSignal);
        if (publishStagedAnswer === undefined) throw new Error("The phone has no answer channel.");
        const sideband = new AbortController();
        const disconnected = (): void => { sideband.abort(new Error("The phone voice session closed before it was ready.")); };
        live.on("closed", disconnected);
        live.on("disconnected", disconnected);
        if (live.finished) disconnected();
        try {
          await publishStagedAnswer(live.sdpAnswer, AbortSignal.any([setup.voiceSignal, sideband.signal]));
        } finally {
          live.off("closed", disconnected);
          live.off("disconnected", disconnected);
        }
        setup.voiceSignal.throwIfAborted();
        if (this.#delegation.hangUpScheduled) throw new CallSetupCancelledError();
        if (!live.sidebandOpen) throw new Error("The phone voice session closed before it was ready.");
        const laptop = movingToPhone ? this.#live : null;
        movedToPhone = laptop !== null && !this.#closeRequests.has(laptop);
        commit?.(movedToPhone);
        if (laptop !== null) {
          if (movedToPhone) setup.handover = this.#shellCall;
          setup.closingLaptop = true;
          await this.#moveCallToPhone();
        }
      } catch (err) {
        await live.close();
        throw err;
      }
    }
    const timedOut: unknown = create.signal.reason;
    const cancellation = setupCancellation(setup) ?? (timedOut instanceof VoiceCreateTimeoutError ? timedOut : undefined);
    if (cancellation !== undefined) {
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "call.setup-cancelled",
        msg: `voice session ${live.sessionId} opened after its call setup was cancelled; closing it`,
        ids: { call: live.sessionId, ...optional({ surface: clientId }, true) },
        data: {},
      });
      await live.close();
      throw cancellation;
    }
    if (isPhone && !live.sidebandOpen) {
      if (movedToPhone) {
        this.#broadcast({ kind: "call.ended", by: "phone-link-failed" });
        this.#emit({ level: "info", src: "bridge", kind: "call.ended", msg: "phone disconnected during handover", data: { by: "phone-link-failed" } });
      }
      await live.close();
      throw new Error("The phone voice session closed before handover finished.");
    }
    const ownsSetupState = this.#pendingCall() === setup;
    if (movingToPhone && ownsSetupState) this.#prepareCallState();
    setup.closingLaptop = false;
    const callIdentity = setup.rejoining ? this.#retainedPhoneCall ?? live.sessionId : live.sessionId;
    this.#correlatedCalls.set(live, callIdentity);
    this.#retainedPhoneCall = null;
    this.#live = live;
    this.#callStandbyEnabled = standbyEnabled;
    this.#callHasCues = call.standbyCues;
    const startedAt = performance.now();
    const savings = new StandbySavings(standbyEnabled, startedAt);
    this.#standbySavings = savings;
    this.#lastStandbySavings = null;
    this.#waitingNotes = 0;
    this.#waitingNoteIds.clear();
    this.#undeliveredNotes = 0;
    this.#standbyPaused = false;
    // Refresh the display while a quiet or paused interval is still open.
    const refreshSavings = setInterval(() => { this.#publishStatus(); }, 5_000);
    refreshSavings.unref();
    if (setup.hasResponseLifetime) setup.promoted = live;
    this.#awaitingAnswer = setup.promoted === undefined ? null : { live, voidAnswer: setup.voidAnswer };
    this.#startupUsed = true;
    this.#startupAbandoned = null;
    const continuation = setup.handover ??
      (this.#shellDrop !== null && (this.#shellDrop.owner === clientId || this.#shellDrop.owner === null) ? this.#shellDrop.call : undefined);
    this.#shellDrop = null;
    const shellCall = this.#shell === null ? undefined : (continuation ?? Symbol("shell call"));
    this.#shellCall = shellCall;
    if (shellCall !== undefined && continuation === undefined) this.#delegation.endConversation();
    // The call is now the live call: it gets its own reply token, and none from before works.
    this.#replyTokens.begin();
    if (this.#muted && (!isPhone || (!movingToPhone && ownsSetupState))) this.#mirrorMute(live, true);
    this.#callOwner = clientId;
    this.#clearOwnerGoneTimer();
    // The provider session's 0 ms is close to now, when it returned its SDP answer.
    this.#delegation.onVoiceStarted(Date.now(), userName, instructions, standbyEnabled);
    savings.requestPending(this.#delegation.requestsInFlight().length > 0, startedAt);
    const onReady = (): void => {
      const sinceCreateMs = Date.now() - createStartedAt;
      this.#emit({
        level: "info",
        src: "voice",
        kind: "voice.ready",
        msg: `voice session ${live.sessionId}: session.started after ${String(sinceCreateMs)} ms`,
        ids: { call: callIdentity },
        data: { sinceCreateMs },
      });
      this.#delegation.onVoiceReady();
      if (setup.rejoining) {
        live.trySend({ kind: "thinking", delegationId: null, content: "The call dropped and the user has returned. Briefly say the call reconnected, then carry on." });
      }
      if (this.#live === live) this.#owedSpeech.flush();
      if (this.#live === live && this.#shell?.closed === true) this.#tellShellSessionEnded(live, shellCall);
    };
    live.on("started", onReady);
    for (const transition of ["paused", "resumed"] as const) {
      live.on(transition, (event) => {
        if (this.#live !== live) return;
        this.#emit({
          level: "info",
          src: "voice",
          kind: `voice.${transition}`,
          msg: `voice session ${live.sessionId}: ${event.type}`,
          ids: { call: callIdentity },
          data: { eventId: event.event_id, clientEventId: event.client_event_id ?? null },
        });
        if (!standbyEnabled) return;
        const paused = transition === "paused";
        savings.transition(paused, performance.now());
        this.#standbyPaused = paused;
        if (!paused) {
          // These shell dispositions have no transcript tracker.
          this.#undeliveredNotes += this.#waitingNotes;
          this.#waitingNotes = 0;
        }
        this.#delegation.onVoiceStandby(paused);
        this.#publishStatus();
      });
    }
    live.on("delegation", (event) => {
      if (this.#live !== live || event.delegation.target !== "client") return;
      // A laptop closing for a move still hands off what it heard before the commit.
      const closing = this.#closeRequests.get(live);
      if (closing !== undefined && closing !== "moved-to-phone") return;
      if (this.#stopping) return;
      if (shellCall !== undefined && this.#shell?.closed === true) {
        const refusal = reportShellNotice(live, shellRefusal(event.delegation.id, "end"));
        if (refusal === null) this.#warnShellEndNotice();
        else {
          this.#noteWaiting();
          void refusal.then(({ confirmed }) => { if (!confirmed) this.#warnShellEndNotice(); });
        }
        return;
      }
      const shell = this.#shell;
      if (shellCall === undefined || shell === null) {
        void this.#delegation.onDelegation(event);
        return;
      }
      void this.#delegation.onDelegation(event, () => shell.capture(event.delegation.id, shellCall));
    });
    // When the user or the voice model last spoke in this call, for reading how long a dropped
    // call had been quiet (an idle teardown) versus mid-conversation (a lost connection).
    let lastVoiceActivityAt: number | null = null;
    live.on("inputTranscript", (event) => {
      lastVoiceActivityAt = Date.now();
      savings.speech(performance.now());
      if (this.#live === live) this.#delegation.onInputTranscript(event);
    });
    live.on("outputTranscript", (event) => {
      lastVoiceActivityAt = Date.now();
      savings.speech(performance.now());
      if (this.#live === live && (!this.#stopping || shellCall === undefined)) this.#delegation.onOutputTranscript(event);
    });
    live.on("appendAccepted", (id) => {
      if (this.#live === live) this.#delegation.onVoiceAppendSettled(id);
    });
    const redactProviderError = providerErrorRedactor(apiKey, projectId);
    live.on("error", (error) => {
      const provider = error.source === "server" ? error.event : null;
      const errorText = redactProviderError(error.source === "server" ? error.event.error.message : error.error.message);
      const code = provider === null ? null : redactProviderError(provider.error.code);
      const correlation = provider?.error.client_event_id ?? provider?.client_event_id;
      if (this.#live === live && provider !== null && correlation !== undefined) {
        this.#delegation.onVoiceAppendSettled(correlation, { code: redactProviderError(provider.error.code) });
      }
      const clientEventId = correlation === undefined ? null : redactProviderError(correlation);
      const message = code === null ? errorText : `${code}: ${errorText}${clientEventId === null ? "" : ` (answering ${clientEventId})`}`;
      this.#emit({
        level: "error",
        src: "voice",
        kind: "voice.error",
        msg: `voice: ${message}`,
        ids: { call: live.sessionId },
        data: { source: provider === null ? "client" : "server", code, message: errorText, clientEventId },
      });
      this.#broadcast({ kind: "log", level: "error", message: `voice: ${redact(message)}` });
    });
    const ended = (why: string, sideband?: SidebandClose, confirmedClose = false) => {
      if (this.#live !== live) return;
      clearInterval(refreshSavings);
      // A sideband loss or local deadline gives no end timestamp for an open provider pause.
      const finalSavings = savings.at(performance.now(), confirmedClose);
      this.#lastStandbySavings = finalSavings;
      this.#standbySavings = null;
      this.#standbyPaused = false;
      this.#undeliveredNotes += this.#waitingNotes;
      this.#waitingNotes = 0;
      this.#live = null;
      this.#voidUnwrittenAnswer(live);
      this.#awaitingAnswer = null;
      this.#liveFinalizers.delete(live);
      this.#replyTokens.retire();
      const request = this.#closeRequests.get(live) ?? null;
      this.#closeRequests.delete(live);
      // A close the bridge asked for (a hang-up, a replacement, a handoff) is never shown as a
      // dropped call, even when its socket closed after the bridge stopped waiting for it.
      this.#endingCall = callIdentity;
      const rejoining = this.#shell?.closed !== true && (request === "phone-rejoining" ||
        (request === null && !this.#delegation.hangUpScheduled &&
         (why === "connection_lost" || why === "disconnected"))) &&
        (this.#mailbox?.notePhoneDrop(request !== null ? "phone-reported" : why === "disconnected" ? "sideband" : "connection-lost") ?? false);
      this.#retainedPhoneCall = rejoining ? callIdentity : null;
      if (rejoining && why !== "connection_lost" && (sideband !== undefined || why === "close-timeout")) {
        const cleanup = live.closeDetachedMedia().then((confirmed) => {
          if (!confirmed) this.#emit({ level: "warn", src: "voice", kind: "call.phone-close-unconfirmed",
            msg: "could not confirm the dropped phone media closed", ids: { call: callIdentity }, data: {} });
        }).finally(() => {
          if (this.#detachedPhoneClose === cleanup) this.#detachedPhoneClose = null;
        });
        this.#detachedPhoneClose = cleanup;
      }
      this.#dropped = request === null && !rejoining ? callDropReason(why) : null;
      this.#shellCall = undefined;
      this.#shellDrop = shellCall !== undefined && clientId !== null && endingLeavesReply(request) ? { call: shellCall, owner: clientId } : null;
      try {
        this.#delegation.onVoiceEnded({ dropped: endingLeavesReply(request) });
      } finally {
        this.#endingCall = null;
      }
      if (!rejoining) {
        const disposition = request === "page" || request === "terminal" || request === "ended-from-laptop" ? "revoked"
          : request === "replaced" ? "continued"
          : request === null && why === "expired" ? "voice-expired" : "ended";
        this.#mailbox?.noteCallEnded(disposition);
      }
      this.#emit({
        level: "info", src: "bridge", kind: "call.standby-savings", msg: "call standby savings",
        ids: { call: callIdentity }, data: finalSavings,
      });
      this.#emit({
        level: "info",
        src: "voice",
        kind: "voice.ended",
        msg: `voice session ended (${why}${sideband === undefined ? "" : `; sideband closed with code ${String(sideband.code)}`})`,
        ids: { call: callIdentity },
        data: {
          reason: why,
          ...(rejoining ? { continuing: true } : {}),
          ...(sideband === undefined ? {} : {
                sideband: {
                  code: sideband.code,
                  closeReason: boundCloseReason(redactProviderError(sideband.reason)),
                  unsent: sideband.unsent,
                },
                msSinceLastVoiceActivity: lastVoiceActivityAt === null ? null : Date.now() - lastVoiceActivityAt,
          }),
        },
      });
      this.#publishStatus();
    };
    this.#liveFinalizers.set(live, () => {
      ended("close-timeout");
    });
    live.on("closed", (event) => {
      const reportedReason: unknown = event.reason;
      // Only documented closure reasons belong in diagnostics.
      const reason =
        reportedReason === "close_requested" || reportedReason === "expired" ||
        reportedReason === "content" || reportedReason === "remote_hangup" ||
        reportedReason === "connection_lost"
          ? reportedReason
          : "unknown";
      this.#emit({
        level: "info",
        src: "voice",
        kind: "voice.closed",
        msg: `voice session ${live.sessionId} closed: ${reason}`,
        ids: { call: callIdentity },
        data: { reason },
      });
      ended(reason, undefined, true);
    });
    live.on("disconnected", (close) => {
      ended("disconnected", close);
    });
    if (movedToPhone) {
      if (outgoingOwner !== null) this.#surfaces.broadcastEvent({ kind: "call.ended", by: "moved-to-phone" }, outgoingOwner);
      this.#emit({ level: "info", src: "bridge", kind: "call.moved-to-phone", msg: "voice session moved to the phone", data: {} });
    }
    const createMs = Date.now() - createStartedAt;
    const user = userName === null ? "unnamed" : "named";
    this.#emit({
      level: "info",
      src: "voice",
      kind: "voice.started",
      msg: `voice session ${live.sessionId} started: created in ${String(createMs)} ms for page ${clientId ?? "(unidentified)"}, user ${user}, bound to ${bound?.label ?? "no session"}`,
      ids: { ...optional({ surface: clientId }, true), call: callIdentity },
      data: { createMs, user, boundTo: bound?.label ?? null, ...(setup.rejoining ? { rejoined: true } : {}) },
    });
    this.#emit({ level: "debug", src: "bridge", kind: "call.summary-coverage", msg: "call summary facts recorded", data: {} });
    this.#forgetSetup(setup);
    this.#publishStatus();
    if (live.providerStarted) onReady();
    live.promoteConversation();
    return { sdpAnswer: live.sdpAnswer, sessionId: live.sessionId };
  }

  /**
   * Starts both listeners and resolves with the TCP port: `127.0.0.1:<port>` and the private socket
   * `~/.agentvox/run/<port>.sock`, with terminal-only routes confined to the socket.
   * An inherited inbox report, when available, gives the first Ready choice a verified
   * candidate before the session's plugin reports to this bridge.
   *
   * The socket is named after the TCP port, so TCP binds first and the socket's checks run once the
   * port is held. A taken TCP port rejects as it always has. A refused socket (see
   * `private-socket.ts`) rejects with a `PrivateSocketRefusal`, and the TCP listener, already up,
   * is closed (with its connections)
   * first, so a refused bridge leaves nothing listening. On Windows there is no socket and the
   * bridge runs on TCP alone, as before; `doctor` is where that is said (an ordinary start shows
   * nothing new).
   */
  async listen(inheritedInbox?: SessionReport): Promise<number> {
    if (inheritedInbox !== undefined && await this.#socketValidationSupported()) {
      try {
        await this.#sessionReports.put(inheritedInbox);
      } catch (err) {
        // The session can report its current inbox if the startup environment was stale.
        if (!(err instanceof InboxVerificationError)) throw err;
      }
    }
    const platform = this.#opts.platform ?? process.platform;
    const requested = this.#opts.config.port;
    const host = privateSocketSupported(platform)
      ? { home: this.#opts.home, platform, uid: process.getuid?.() ?? -1 }
      : null;
    // TCP binds first, for a fixed port as well as port 0: a bridge holds its TCP port for its
    // whole life, so once this process holds the port no bridge for it can still be alive, and
    // whatever socket file is at the path is not a live bridge's to protect. A live bridge that
    // cannot answer a connect (a full listen queue reads as ECONNREFUSED on macOS) is thereby
    // refused by EADDRINUSE before its socket is touched, and two starts racing for one port
    // cannot both reach the socket. The port listens for a moment before a socket refusal.
    let port: number;
    try {
      port = await this.#listenTcp();
    } catch (err) {
      // A taken port in the same home may be another bridge: say so, rather than the raw error.
      if (host !== null && requested !== 0 && (err as NodeJS.ErrnoException).code === "EADDRINUSE") {
        const path = bridgeSocketPath(host.home, requested);
        if (socketPathFits(path, platform)) await refuseIfBridgeAnswers(path);
        if (await olderBridgeAnswers(requested)) {
          throw new PrivateSocketRefusal("port-in-use", `Port ${String(requested)} is held by what appears to be an older Agent Vox; stop it with that version's vox stop before starting this version.`);
        }
        throw new PrivateSocketRefusal("port-in-use", `Port ${String(requested)} is already in use.`);
      }
      // A denied bind is a sandbox around the command (such as a coding agent's), not a busy port.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        throw new PrivateSocketRefusal(
          "not-permitted",
          `Agent Vox won't start: it is not allowed to listen on 127.0.0.1 (${code}). If a sandbox runs this command, such as a coding agent's, allow it network access and start again.`,
        );
      }
      throw err;
    }
    if (host === null) {
      this.#publishStatus();
      return port;
    }
    try {
      await this.#opts.beforePrivateSocket?.(port);
      const socketPath = await preparePrivateSocket(host, port);
      const socketServer = this.#router.createServer("socket");
      await listenPrivately(socketServer, socketPath);
      this.#socketHttp = socketServer;
      this.#socketPath = socketPath;
    } catch (err) {
      // `server.close()` settles only once every connection has ended, and neither it nor
      // `closeAllConnections()` ends an upgraded (WebSocket) one, so a page that reconnected in
      // this window would hold the refusal back forever. End the connections first.
      this.#http?.closeAllConnections();
      this.#surfaces.close();
      await closeServer(this.#http);
      this.#http = null;
      this.#port = null;
      throw err;
    }
    this.#publishStatus();
    return port;
  }

  /** The private socket's path once {@link listen} has bound it; null before then and on Windows. */
  get socketPath(): string | null {
    return this.#socketPath;
  }

  /** Binds the TCP listener on 127.0.0.1 and resolves with its port. */
  #listenTcp(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = this.#router.createServer("tcp");
      this.#http = server;
      server.once("error", reject);
      server.listen(this.#opts.config.port, LOOPBACK_ADDRESS, () => {
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : this.#opts.config.port;
        this.#port = port;
        resolve(port);
      });
    });
  }

  /** Raises a usable companion tab for this bridge. Idle Ready needs one that offers Call. */
  focusPage(callableOnly: boolean | "placement" = false, signal?: AbortSignal): Promise<boolean> {
    if (this.#port === null) return Promise.resolve(false);
    return focusPage(`http://127.0.0.1:${String(this.#port)}`, this.#commands.run, process.platform, callableOnly, signal);
  }

  /**
   * Stops the bridge: its adapter, the commands it started, mailbox, live call, router, surfaces and
   * listeners. Resolves once both listeners have closed, every command it started has exited, and the
   * mailbox's erasures have landed or its short wait has run out, so a caller that exits the
   * process right after leaves no phone call's state in the bucket and no child running. Cancelled
   * voice setups also finish closing any sessions that OpenAI creates before the caller can exit the
   * process. New calls are refused synchronously, before any asynchronous shutdown work begins.
   */
  async close(): Promise<void> {
    this.#shutdownStarted = true;
    this.#stopping = true;
    const create = this.#creatingVoice;
    const cancelCreateDeadline = create === null ? undefined : unrefTimer(() => { create.abort(); }, SHUTDOWN_VOICE_CREATE_DEADLINE_MS);
    this.#clearOwnerGoneTimer();
    await this.#settleShellForShutdown();
    this.#finishPhoneRejoin("ended-from-laptop", "revoked");
    this.#owedSpeech.clear();
    clearInterval(this.#reportSweep);
    this.#cancelSetups();
    this.#sayNotices.close();
    this.#clearCallNotices();
    this.#unsubscribeAdapter?.();
    this.#unsubscribeAdapter = null;
    // No command the bridge started may outlive it: a `claude agents` lookup left running would
    // still write the user's Claude state after the bridge has gone.
    const stoppingCommands = this.#commands.close();
    // The mailbox erases a phone call's last status as it stops; the process may exit right after.
    const erasing = this.#mailbox?.stop();
    const live = this.#live;
    if (live !== null) {
      if (!this.#closeRequests.has(live)) this.#closeRequests.set(live, "bridge-stopping");
      this.#voidUnwrittenAnswer(live);
    }
    // A pending answer can be refused while the provider is still creating or closing a session.
    this.#callAnswers.close();
    if (live !== null) await this.#closeLive(live, "bridge-stopping");
    // Let the call settle its unheard replies, then end delivery before cancelling its transport:
    // shutdown is never reported as a failed request, and no deadline outlives the listeners.
    this.#delegation.close();
    this.#adapter?.close();
    this.#surfaces.close();
    await stoppingCommands;
    // Stop accepting connections before settling pending shell listens, so a client can tell
    // bridge shutdown from a session ending on a bridge that is still reachable.
    const closingSocket = closeServer(this.#socketHttp);
    this.#shell?.close();
    await Promise.all([closeServer(this.#http), closingSocket]);
    // Refuse pending answers before waiting for OpenAI. The setup queue owns late provider
    // creation and its close handshake, even after the answer transport has gone away.
    await Promise.all([erasing, this.#callSetups.run(() => undefined)]).finally(() => { cancelCreateDeadline?.(); });
  }

  /**
   * What the bound session's plugin gets from `POST /api/reply-token`: the live call's token and
   * the row that hands it to the main conversation, only for the bound session's exact, known id
   * while a call is live.
   */
  #replyTokenFor(sessionId: string): ReplyTokenAnswer {
    const token = this.#replyTokens.current;
    const bound = this.boundSession?.sessionId ?? null;
    if (token === null || bound === null || bound !== sessionId) return { token: null, handoff: null };
    return { token, handoff: renderCallStartRow(token) };
  }

  /**
   * A `say` call from Claude's tool: session filtering precedes the router's handoff, and the
   * outcome records what that handoff did rather than assuming session eligibility means speech.
   * While nothing is bound, only a call naming no session is eligible: there is no session to
   * tell it apart from. No accepted text is saved for a future call.
   *
   * The calling session sees a notice for each reply at its final fate: at once for a reply spoken
   * or refused by the transport, and for a reply held behind a permission question only when it
   * plays or is dropped. When a drop leaves a reply to be offered on the next call, the router
   * keeps it and the notice says so: a reply that was sent and left unheard gets it after its sent
   * notice, and a held reply gets it as its only notice, in place of the not-spoken one. A reply
   * refused for its reply token shows one too, since something tried to speak in this session and
   * was stopped. A reply refused for its text or the hold's size (trigger phrase, hold full) shows
   * none; Claude already has the refusal as its tool result.
   */
  #say(call: SayCall, listener: "socket" | "tcp", signal: AbortSignal): SayOutcome | Promise<SayOutcome> {
    if (this.#shell !== null) {
      const shell = this.#shell;
      // A reply the bridge took over before the session ended is still answered with its fate.
      const completed = shell.closed && !this.#stopping && listener === "socket" && call.shellSessionId === shell.id
        ? shell.completion(call.requestId) : undefined;
      if (completed !== undefined) return completed;
      if (this.#stopping || listener !== "socket" || !shell.matches(call.shellSessionId ?? null)) return SAY_NOT_BOUND_SESSION_OUTCOME;
      return shell.reply(call.requestId, (origin, requestId) =>
        this.#deliverShellReplyOrHold(origin, requestId, call.text, () => { shell.replyNotHeard(requestId); }), signal);
    }
    if (call.shellSessionId !== undefined) return SAY_NOT_BOUND_SESSION_OUTCOME;
    // After the session filter: no call means nothing to speak into, which is what Claude needs to
    // know (a token retired by a hang-up reads as no-live-call); with a call live, only a say
    // carrying its token reaches the router.
    const requestId = this.#delegation.requestInScope();
    const deliver = (): SayOutcome => {
      if (this.#live === null) {
        // Spoken nowhere and kept for no call, but newer than a reply a dropped call left.
        this.#delegation.onSayWithoutCall();
        return SAY_NO_LIVE_CALL_OUTCOME;
      }
      if (!this.#replyTokens.accepts(call.replyToken)) return SAY_TOKEN_REFUSED_OUTCOME;
      return this.#delegation.acceptSay(call.text, (fate) => {
        // A reply kept for the next call is announced by the router's `replyKept`, once.
        if (fate.kind === "kept") return;
        this.#publishSayNotice(call, fate.kind === "sent" ? "sent" : "no-live-call", requestId);
      });
    };
    const adapter = this.#adapter;
    if (adapter !== null) {
      const outcome = adapter.acceptSay(call, deliver);
      switch (outcome) {
        case SAY_SENT_OUTCOME:
          this.#publishSayNotice(call, "sent", requestId);
          break;
        case SAY_NO_LIVE_CALL_OUTCOME:
          this.#publishSayNotice(call, "no-live-call", requestId);
          break;
        case SAY_TOKEN_REFUSED_OUTCOME:
          this.#publishSayNotice(call, "reply-token-refused", requestId);
          break;
      }
      return outcome;
    }
    const outcome: SayOutcome = call.sessionId === null ? deliver() : SAY_NOT_BOUND_SESSION_OUTCOME;
    this.#emit(sayReceivedEvent(call, outcome, outcome === SAY_SENT_OUTCOME ? this.#delegation.requestInScope() : null));
    return outcome;
  }

  /**
   * Delivers a shell reply, and holds one its call refused so the bridge can speak it to that call
   * once the call takes it, even if the agent never retries. Text holding a trigger phrase is
   * never held: the voice agent would act on it, and the agent is told to reword it on retry.
   */
  #deliverShellReplyOrHold(origin: symbol | undefined, requestId: string, text: string, reportUnconfirmed: () => void): SayOutcome {
    const outcome = this.#deliverShellReply(origin, text, reportUnconfirmed);
    if (outcome === "reply-unavailable" && origin !== undefined && !containsTriggerPhrase(text, null)) {
      this.#owedSpeech.hold(origin, requestId, text);
    } else {
      this.#owedSpeech.release(requestId);
    }
    return outcome;
  }

  /**
   * One attempt to speak a held reply to `call`, by the same ownership rules as
   * {@link #deliverShellReply}: refused while that call, a reconnect of it or its committed
   * handover may still take it; gone once it never can.
   */
  #speakOwedReply(call: symbol, requestId: string, text: string): OwedAttempt {
    const live = this.#live;
    if (live !== null && call === this.#shellCall) {
      const closing = this.#closeRequests.get(live);
      if (closing === undefined) {
        const shell = this.#shell;
        const sent = live.canAppend && this.#delegation.speakHeldShellReply(requestId, text, () => { shell?.replyNotHeard(requestId); });
        if (sent === false) return "refused";
        if (this.#stopping) {
          this.#delegation.stopFollowingReplies();
          this.#stopReplies?.appended({ text, ...sent });
        }
        return "spoken";
      }
      if (this.#callOwner !== null && endingLeavesReply(closing)) return "refused";
    }
    if (this.#shellDrop?.call === call || this.#setups.some((setup) => setup.handover === call && setup.cancellation === undefined)) {
      return "refused";
    }
    return "gone";
  }

  /** A sideband can refuse while the originating call still owns the request. */
  #deliverShellReply(origin: symbol | undefined, text: string, reportUnconfirmed: () => void): SayOutcome {
    if (origin === undefined) return SAY_NO_LIVE_CALL_OUTCOME;
    const live = this.#live;
    if (live !== null && origin === this.#shellCall) {
      const closing = this.#closeRequests.get(live);
      if (closing === undefined) {
        const outcome = this.#delegation.acceptSay(text, undefined, reportUnconfirmed);
        return outcome === SAY_NO_LIVE_CALL_OUTCOME ? SAY_REPLY_UNAVAILABLE_OUTCOME : outcome;
      }
      if (this.#callOwner !== null && endingLeavesReply(closing)) return SAY_REPLY_UNAVAILABLE_OUTCOME;
    }
    // A dropped call can reconnect on its original surface, and a committed handover keeps
    // ownership while its replacement sideband connects.
    if (this.#shellDrop?.call === origin || this.#setups.some((setup) => setup.handover === origin && setup.cancellation === undefined)) {
      return SAY_REPLY_UNAVAILABLE_OUTCOME;
    }
    return SAY_NO_LIVE_CALL_OUTCOME;
  }

  /**
   * Tells whoever sent `reply` that it was not heard: a shell request through its own report, which
   * `vox listen` surfaces, and a Claude session through a notice in its terminal.
   */
  #reportReplyNotHeard(reply: TrackedReply, outcome: "append-rejected" | "not-heard"): void {
    if (reply.reportUnconfirmed !== undefined) reply.reportUnconfirmed();
    else this.#publishSayNotice({ sessionId: this.boundSession?.sessionId ?? null, text: reply.text }, outcome, reply.requestId);
  }

  /** Records only notices actually issued, with the request attribution captured at the say. */
  #publishSayNotice(call: { readonly sessionId: string | null; readonly text: string }, outcome: SayNoticeOutcome, requestId: string | null): void {
    if (!this.#sayNotices.publish(call, outcome) || outcome === "sent") return;
    this.#emit({ level: "debug", src: "bridge", kind: "request.notice-issued", msg: "unspoken reply notice issued", ids: optional({ request: requestId }, true), data: { reason: outcome } });
  }

  /**
   * Hands an event from the bound session's adapter to the router, and republishes state when the
   * adapter's description changed. A router failure is recorded, never thrown back at the adapter.
   */
  #onAgentEvent(event: AgentEvent): void {
    try {
      this.#delegation.onAgentEvent(event);
    } catch (err) {
      const error = errorMessage(err);
      this.#emit({
        level: "error",
        src: "bridge",
        kind: "router.event-failed",
        msg: `event ${event.kind} failed: ${error}`,
        data: { event: event.kind, error },
      });
    }
    if (event.kind === "agent.changed") this.#publishStatus();
  }

  #publishStatus(): void {
    this.#publishState();
  }

  /** Publishes the surface contract's state, when it changed. */
  #publishState(): void {
    if (this.#shell?.closed === true && !this.#shellBindingReserved()) {
      this.#shell = null;
      this.#shellEndNotice = undefined;
    }
    this.#stateStore.set(this.#deriveState());
    if (this.#startupAbandoned !== null && this.abandonStartup(this.#startupAbandoned)) this.#opts.exit?.();
  }

  #deriveState(): BridgeState {
    const agent = this.#shell?.describe() ?? (this.boundSession === null ? null : (this.#adapter?.describe() ?? null));
    return deriveBridgeState({
      tcp: this.#http?.listening === true ? "listening" : "port-in-use",
      agent: agent?.platform ?? CLAUDE_CODE_PLATFORM,
      bound: agent === null ? null : { label: agent.session.label, cwd: agent.session.cwd, sessionId: agent.session.id, bindingGeneration: this.#bindingGeneration },
      sessionReachable: agent?.session.reachable ?? false,
      activitySeen: agent?.session.activitySeen ?? false,
      callPhase: this.#callPhase(),
      callMedia: this.#callMedia(),
      phoneHandover: this.#phoneHandover(),
      ...(this.#mailbox?.awaitingRejoin == null ? {} : { rejoin: this.#mailbox.awaitingRejoin }),
      placement: this.#placement,
      ...(this.#dropped === null ? {} : { dropped: this.#dropped }),
      tokenGeneration: this.#replyTokens.generation,
      // Retained phone calls have no voice session or standby cues until media commits.
      ...(this.#mailbox?.awaitingRejoin == null ? { standby: this.#standbyState() } : {}),
      muted: this.#muted,
      requests: this.#delegation.requestsInFlight(),
      lastEndedRequest: this.#delegation.lastEndedRequest(),
      movedFrom: this.#delegation.movedFrom(),
      pendingPermission: this.#delegation.pendingPermission(),
      pendingLink: this.#mailbox?.status().pending ?? null,
      remoteLinksConfigured: this.#mailbox !== null,
      voiceMissing: this.#voiceMissing(),
    });
  }

  /** The live call's savings, or the final value until the next call opens. */
  #standbyState(): CallStandby {
    const savings = this.#standbySavings?.at(performance.now()) ?? this.#lastStandbySavings;
    return {
      enabled: this.#callStandbyEnabled ?? this.#opts.config.standbyEnabled,
      paused: this.#standbyPaused,
      waitingNotes: this.#waitingNotes + this.#waitingNoteIds.size,
      ...(this.#undeliveredNotes > 0 ? { undeliveredNotes: this.#undeliveredNotes } : {}),
      savings: savings === null ? null : {
        mode: savings.mode,
        milliseconds: Math.floor(savings.milliseconds / 1_000) * 1_000,
        usd: Math.floor(savings.usd * 1_000) / 1_000,
      },
    };
  }

  /** Signals commentary that the caller can hear once they wake the call. */
  #noteWaiting(id?: string): void {
    if (!this.#standbyPaused) return;
    if (id === undefined) this.#waitingNotes += 1;
    else this.#waitingNoteIds.add(id);
    this.#publishStatus();
  }

  /** The `.env` settings a call needs that this bridge lacks, by name; presence only. */
  #voiceMissing(): VoiceSetting[] {
    return missingVoiceSettings(this.#voiceSettings);
  }

  /**
   * What a call with none up still lacks once the settings have been read again. They are read
   * again only when something is missing or OpenAI refused the last start over them, so a person
   * who fixed `.env` can press Call again without restarting anything, and `.env` is not read on
   * every press. Publishes the state when the read changed what is missing; records names only.
   */
  #voiceMissingAfterReread(): VoiceSetting[] {
    const before = this.#voiceMissing();
    const reread = this.#opts.rereadVoiceSettings;
    const reason = before.length > 0 ? "missing" : this.#voiceSettingsRefused ? "refused" : null;
    if (reason === null || reread === undefined) return before;
    this.#voiceSettingsRefused = false;
    this.#voiceSettings = reread();
    const after = this.#voiceMissing();
    this.#emit({
      level: after.length === 0 ? "info" : "warn",
      src: "bridge",
      kind: "voice.settings-reread",
      msg:
        after.length === 0
          ? `read .env again (${reason === "missing" ? "a setting was missing" : "OpenAI refused the last start"})`
          : `still missing after reading .env again: ${after.join(", ")}`,
      data: { reason, missing: after },
    });
    if (after.join() !== before.join()) this.#publishState();
    return after;
  }

  #mintCallId(): string {
    this.#callIds += 1;
    return `call-${String(this.#callIds)}`;
  }

  /**
   * Whether a call is up or on its way for the bound session: being set up or live, or placed
   * and waiting for its page. A call being hung up (`ending`) or a lapsed placement is not.
   */
  #callUpOrPlaced(): boolean {
    const phase = this.#callPhase();
    return phase === "connecting" || phase === "live" || this.#placement?.status === "waiting";
  }

  /** Identifies the call a person can confirm ending, including one still being placed. */
  #upOrPlacedCallId(): string | null {
    return this.#callUpOrPlaced() ? (this.#callId ??= this.#mintCallId()) : null;
  }

  /** Clears the call notices (waiting/lapsed placement and last drop) on an explicit call action. */
  #clearCallNotices(): void {
    this.#dropped = null;
    this.#placementTimer?.();
    this.#placementTimer = null;
    this.#placement = null;
    this.#placementBindingGeneration = null;
    this.#temporaryPlacementBinding = false;
    this.#ringTarget = null;
  }

  /** Waits for the page to connect, preserving a binding the placement did not create. */
  #startPlacement(surfaceId: string, startOnArrival: boolean, releaseOnExpiry: boolean, target?: SessionChoice): string {
    this.#clearCallNotices();
    // A stale page from a previous bridge run must never pick up a ring in this one.
    const id = `${this.#stateStore.run}-${this.#mintCallId()}`;
    this.#callId = id;
    const waitMs = this.#opts.placementWaitMs?.() ?? PLACEMENT_WAIT_MS;
    const sessionId = target?.session.sessionId ?? this.#adapter?.session.sessionId ?? undefined;
    this.#placement = { id, status: "waiting", expiresAt: Date.now() + waitMs,
      ...(startOnArrival ? { startOnArrival: true } : {}),
      ...optional({ sessionId: target === undefined ? undefined : sessionId, sessionLabel: target?.session.label }) };
    this.#ringTarget = target ?? null;
    const generation = this.#bindingGeneration;
    this.#placementBindingGeneration = generation;
    this.#temporaryPlacementBinding = releaseOnExpiry;
    this.#placementTimer = unrefTimer(() => {
      void this.#choosingSession(() => { this.#expireRing(id, sessionId, surfaceId, waitMs); });
    }, waitMs);
    this.#emit({
      level: "info",
      src: "bridge",
      kind: "call.placed",
      msg: `call ${id} placed; waiting for a page to start it`,
      ids: { surface: surfaceId },
      data: { callId: id },
    });
    this.#publishState();
    return id;
  }

  /** Only an unanswered ring can carry its own temporary binding across a session clear. */
  #ringOwnsBinding(): boolean {
    return this.#temporaryPlacementBinding && this.#placement?.status === "waiting" &&
      this.#placement.startOnArrival !== true;
  }

  /** A placement without its own ring binding loses consent when the binding changes. */
  #lapseRingForBindingChange(): void {
    const ring = this.#placement;
    if (ring?.status !== "waiting") return;
    this.#clearCallNotices();
    const sessionId = ring.sessionId ?? this.#adapter?.session.sessionId ?? undefined;
    this.#placement = { id: ring.id, status: "lapsed", ...optional({ sessionId }) };
  }

  /** Releases unanswered pickup and only the binding this placement created. */
  #expireRing(id: string, sessionId: string | undefined, surfaceId: string, waitMs: number): void {
    if (this.#placement?.id !== id || this.#placement.status !== "waiting") return;
    const temporary = this.#temporaryPlacementBinding;
    const destination = this.#ringTarget?.session.sessionId ?? this.#adapter?.session.sessionId ?? sessionId;
    this.#clearCallNotices();
    this.#placement = { id, status: "lapsed", ...optional({ sessionId: destination }) };
    if (temporary && this.#callPhase() === "idle") this.#unbindClaudeSession();
    this.#emit({
      level: "warn",
      src: "bridge",
      kind: "call.placement-lapsed",
      msg: `no page picked up ring ${id} within ${String(waitMs)} ms`,
      ids: { surface: surfaceId },
      data: { callId: id, waitedMs: waitMs },
    });
    this.#publishState();
  }

  /** Withdraws the outgoing binding's requests before closing its adapter, as on a normal bind. */
  #unbindClaudeSession(): void {
    const previous = this.#adapter;
    if (previous === null) return;
    const label = previous.describe().session.label;
    this.#unsubscribeAdapter?.();
    this.#unsubscribeAdapter = null;
    this.#adapter = null;
    this.#bindingGeneration += 1;
    this.#delegation.onSessionBound({ sameSession: false, previous: { label, adapter: previous } });
    previous.close();
    this.#replyTokens.retire();
    this.#sayNotices.clear();
    this.#mailbox?.retireInvalidInvitation();
    this.#emit({ level: "info", src: "bridge", kind: "session.unbound", msg: `unbound from ${label}`, data: { label } });
  }

  /** Rings for the named session without displacing an existing call or refreshing a waiting ring. */
  async #ringFromSession(sessionId: string): Promise<string> {
    this.#requirePlacementAllowed();
    const refuseBusy = (): void => {
      const ringingFor = this.#placement?.sessionId ?? this.boundSession?.sessionId;
      if (this.#callPhase() !== "idle" || (this.#callUpOrPlaced() && ringingFor !== sessionId)) {
        throw new CommandRefusal("not-allowed-now", "Can't ring while a call is active or another session is ringing.");
      }
    };
    refuseBusy();
    const port = this.#port;
    if (port === null) throw new CommandRefusal("not-allowed-now", "Can't ring: the companion page is unavailable.");
    const page = companionPageUrl(port, null);
    const message = `Ringing. Open ${page} and press Start call.`;
    if (this.#placement?.status === "waiting") return message;
    const missing = this.#voiceMissingAfterReread();
    if (missing.length > 0) throw new CommandRefusal("unavailable", cantCallMessage(missing));
    let target: SessionChoice | undefined;
    let temporaryBinding = false;
    if (this.boundSession?.sessionId !== sessionId) {
      // Hosts without the band can resolve their exact live inbox through the session listing.
      // A known retired identity cannot be revived by a listing.
      const generation = this.#bindingGeneration;
      const hasReport = this.#sessionReports.get(sessionId) !== null;
      const startup = this.#ringStartupSession;
      const prepared = !hasReport && startup?.session.sessionId === sessionId && startup.current() ? startup : null;
      const listed = prepared === null && !hasReport && this.#opts.resolveBoundSession === undefined;
      const selection = prepared ?? (listed ? null : await this.#selectSessionForAction(sessionId));
      const session = selection?.session ?? await this.#resolveListedForAction(sessionId);
      if (listed && await this.#socketValidationSupported()) await this.#checkInbox(session.socketPath);
      this.#requirePlacementAllowed();
      refuseBusy();
      if (session.sessionId !== sessionId || this.#bindingGeneration !== generation ||
          this.#sessionReports.isRetired(sessionId) || selection?.current() === false) {
        throw new CommandRefusal("not-allowed-now", "Can't ring: the invoking session is no longer available.");
      }
      const listingBased = selection?.listingBased ?? true;
      // Defer binding on a phone-capable bridge as a mint can still be in flight and can rely
      // on its current generation. An unanswered ring must never retire that invitation.
      if (this.#adapter !== null || this.#shell !== null || this.#mailbox !== null) {
        target = { session, listingBased, current: selection?.current ?? (() => true) };
      } else {
        this.bindSession(session, { listingBased });
        temporaryBinding = true;
      }
      if (prepared !== null && temporaryBinding) this.#ringStartupSession = null;
    }
    const id = this.#startPlacement("ring", false, temporaryBinding, target);
    const show = this.#opts.showRingPage;
    if (show !== undefined) {
      void this.focusPage("placement").then((focused) => {
        if (!focused && this.#placement?.id === id && this.#placement.status === "waiting") show(port);
      });
    }
    return message;
  }

  /** Runs `choose` once every earlier session choice has finished; see {@link #sessionChoices}. */
  #choosingSession<T>(choose: () => Promise<T> | T): Promise<T> {
    return this.#sessionChoices.run(choose);
  }

  /**
   * The session with this id as it runs now, for an adapter whose session lost its inbox socket
   * (a resumed session runs in a new process). Discovery failures reject so the adapter does not
   * mistake an unresolved retired conversation for one proven to have no successor.
   */
  async #lookUpSession(sessionId: string, listingBased: boolean): Promise<BoundSession> {
    return listingBased ? this.#resolveListedForAction(sessionId) : this.#resolveBoundSession(sessionId);
  }

  /** The session `sessionId` names now: an injected resolver or its own validated report. */
  async #resolveBoundSession(sessionId: string): Promise<BoundSession> {
    if (this.#sessionReports.isRetired(sessionId)) throw new SessionResolutionError("Can't find this session. Press Call in the session you want.");
    const report = this.#sessionReports.get(sessionId);
    if (report === null && this.#opts.resolveBoundSession !== undefined) return this.#opts.resolveBoundSession(sessionId);
    if (report === null) throw new SessionResolutionError("Can't find this session. Press Call in the session you want.");
    const generation = this.#sessionReports.generation(sessionId);
    const assertCurrent = (): void => {
      if (!this.#sessionReports.isCurrent(report, generation)) throw new SessionResolutionError("This session changed. Press Call in the session you want.");
    };
    const pid = await this.#checkInbox(report.socketPath);
    assertCurrent();
    const interrupt = await detectInterruptCapability(pid, { runCommand: this.#commands.run });
    assertCurrent();
    return { sessionId: report.sessionId, socketPath: report.socketPath, token: report.token,
      cwd: report.cwd, label: basename(report.cwd), interrupt };
  }

  /** A direct user action retains Call's listing lookup on an unsupported host; page binding stays report-only. */
  async #resolveListedForAction(sessionId: string): Promise<BoundSession> {
    try {
      if (this.#opts.resolveListedSession !== undefined) return await this.#opts.resolveListedSession(sessionId);
      const { resolveSession } = await import("./claude/sessions.js");
      return await resolveSession(sessionId, { cwd: process.cwd(), runCommand: this.#commands.run, emit: this.#emit,
        ...optional({ socketDir: this.#opts.listingSocketDir }) });
    } catch (err) {
      if (err instanceof SessionResolutionError) throw new CommandRefusal("not-allowed-now", err.message);
      throw err;
    }
  }

  /** Resolves a surface's session id to the live session it names, refusing one that is gone. */
  async #resolveForSurface(sessionId: string): Promise<{ readonly session: BoundSession; readonly current: () => boolean }> {
    const report = this.#sessionReports.get(sessionId);
    const generation = this.#sessionReports.generation(sessionId);
    const current = (): boolean => report === null
      ? this.#opts.resolveBoundSession !== undefined && !this.#sessionReports.isRetired(sessionId)
      : this.#sessionReports.isCurrent(report, generation);
    try {
      const session = await this.#resolveBoundSession(sessionId);
      if (!current()) throw new SessionResolutionError("This session changed. Press Call in the session you want.");
      return { session, current };
    } catch (err) {
      if (err instanceof SessionResolutionError) throw new CommandRefusal("not-allowed-now", err.message);
      throw err;
    }
  }

  /**
   * Selects the session for a direct user Call or phone invitation. Only unsupported ownership
   * validation permits the existing listing fallback; a failed supported-host report is never
   * replaced by listing data. The freshness predicate must still hold when binding commits.
   */
  async #selectSessionForAction(sessionId: string): Promise<SessionChoice> {
    const listingBased = !(await this.#socketValidationSupported());
    if (listingBased) return { session: await this.#resolveListedForAction(sessionId), current: () => true, listingBased };
    return { ...await this.#resolveForSurface(sessionId), listingBased };
  }

  /** Refuses a placement before it can mutate call or binding state once shutdown has begun. */
  #requirePlacementAllowed(): void {
    if (this.#stopping) throw new CommandRefusal("not-allowed-now", BRIDGE_STOPPING_REASON);
  }

  /** Describes the current call so the person can decide whether to end it. */
  #busyCallResult(call: string): CommandResult<"call.place"> {
    return {
      outcome: "busy",
      call,
      starting: this.#callPhase() !== "live",
      media: this.#callMedia(),
      session: { label: this.boundSession?.label ?? "another session" },
    };
  }

  /**
   * A direct Call action authorizes the companion to start for `sessionId`. Runs as
   * one session choice. A page may still start a call during lookup, and a confirmation applies
   * only to the call the person agreed to end.
   */
  async #placeCall(
    surface: SurfaceIdentity,
    sessionId: string,
    replacing: string | undefined,
  ): Promise<CommandResult<"call.place">> {
    this.#requirePlacementAllowed();
    // With a call up or placed, the settings it uses stay as they are.
    const missing = this.#callUpOrPlaced() ? this.#voiceMissing() : this.#voiceMissingAfterReread();
    if (missing.length > 0) throw new CommandRefusal("unavailable", cantCallMessage(missing));
    const bound = this.boundSession;
    const boundHere = bound !== null && bound.sessionId === sessionId;
    const takingOwnRing = this.#placement?.status === "waiting" && this.#placement.startOnArrival !== true &&
      (this.#placement.sessionId ?? bound?.sessionId) === sessionId;
    if (boundHere && this.#callUpOrPlaced() && !takingOwnRing) return { outcome: "here" };
    const callId = this.#upOrPlacedCallId();
    if (callId !== null && replacing !== callId && !takingOwnRing) return this.#busyCallResult(callId);
    // Resolve before ending anything, so a session that is gone costs the other call nothing.
    const selection = boundHere ? null : await this.#selectSessionForAction(sessionId);
    this.#requirePlacementAllowed();
    if (selection !== null && !selection.current()) throw new CommandRefusal("not-allowed-now", "This session changed. Press Call in the session you want.");
    if (this.#finishPhoneRejoin("ended-from-laptop", "continued")) await Promise.resolve();
    const currentCallId = this.#upOrPlacedCallId();
    if (currentCallId !== null) {
      if (currentCallId !== callId) return this.#busyCallResult(currentCallId);
      await this.#hangUp(surface, true);
    }
    this.#requirePlacementAllowed();
    const newerCallId = this.#upOrPlacedCallId();
    if (newerCallId !== null) return this.#busyCallResult(newerCallId);
    if (selection !== null && !selection.current()) throw new CommandRefusal("not-allowed-now", "This session changed. Press Call in the session you want.");
    if (boundHere && this.boundSession?.sessionId !== sessionId) throw new CommandRefusal("not-allowed-now", "This session changed. Press Call in the session you want.");
    if (selection !== null) this.#bindResolvedForSurface(surface, sessionId, selection.session, { listingBased: selection.listingBased, moduleReported: !selection.listingBased });
    return { outcome: "placing", call: this.#startPlacement(surface.id, true, selection !== null && bound === null) };
  }

  /**
   * The asking agent's `ready` (see `readyResultSchema` in the contracts package): gets a call
   * ready for that agent's own session, for the person to start by pressing Call. Runs as one
   * session choice, so it cannot race Call, `session.bind` or a phone offer. It may bind an idle
   * bridge, moving the binding off a session that has no call; it never starts, places, moves or
   * ends a call, and so never spends anything.
   *
   * "Idle" is checked by {@link #readyRefusal} on entry and again immediately before binding,
   * since the session lookup yields: no call in any phase (including a laptop call closing while a
   * phone takes it over), no placement, no shell call and no outstanding phone invitation, which a
   * rebind would retire. Once the caller disconnects or the decision deadline passes, nothing
   * can bind and abandoned discovery leaves the queue. The page is raised
   * after the choice commits, within {@link READY_FOCUS_MS}. Cancellation stops the browser search
   * and preserves any committed binding. A binding that changed meanwhile is not reported as ready.
   */
  async readyCall(sessionId: string, caller: AbortSignal = new AbortController().signal): Promise<ReadyResult> {
    const unavailable = { outcome: "unavailable", message: READY_ABANDONED } as const;
    const decisionSignal = AbortSignal.any([caller, AbortSignal.timeout(READY_SERVER_DEADLINE_MS)]);
    const abandoned = (): boolean => decisionSignal.aborted;
    if (abandoned()) return unavailable;
    let onAbort!: () => void;
    const cancelled = new Promise<typeof unavailable>((resolve) => {
      onAbort = () => { resolve(unavailable); };
    });
    decisionSignal.addEventListener("abort", onAbort, { once: true });
    const choice = this.#choosingSession(async (): Promise<ReadyResult | { readonly label: string; readonly bound: true }> => {
      if (abandoned()) return unavailable;
      const refusal = this.#readyRefusal(sessionId);
      if (refusal !== null) return refusal;
      const missing = this.#voiceMissingAfterReread();
      if (missing.length > 0) return { outcome: "unavailable", message: cantCallMessage(missing) };
      // Discovery only returns a candidate. Only this queued choice may commit it.
      let selection;
      try {
        const discovery = this.#selectSessionForAction(sessionId).then(async (candidate) => {
          // Interrupt discovery can outlive the inbox even when the session report stays current.
          const probe = this.#opts.presence?.probe ?? SYSTEM_PROBE;
          if (!(await probe.socketExists(candidate.session.socketPath))) throw new InboxVerificationError();
          return candidate;
        });
        selection = await Promise.race([discovery, cancelled]);
      } catch (err) {
        if (abandoned()) return unavailable;
        if (!(err instanceof CommandRefusal) && !(err instanceof InboxVerificationError)) throw err;
        return this.#readyRefusal(sessionId) ?? { outcome: "unknown-session", message: err.message };
      }
      // The lookup yielded: anything may have started, and the caller may have gone.
      if ("outcome" in selection || abandoned()) return unavailable;
      const late = this.#readyRefusal(sessionId);
      if (late !== null) return late;
      // A listing lookup matches names too; only the caller's own session may be bound.
      if (selection.session.sessionId !== sessionId || this.#sessionReports.isRetired(sessionId) || !selection.current()) {
        return { outcome: "unknown-session", message: "Agent Vox can't find this exact session. Try again." };
      }
      // A resumed session can keep its id while changing where or how it accepts messages.
      const bound = this.boundSession;
      if (bound?.sessionId !== sessionId || bound.socketPath !== selection.session.socketPath || bound.token !== selection.session.token) {
        this.bindSession(selection.session, { surfaceId: READY_SURFACE_ID, listingBased: selection.listingBased, moduleReported: !selection.listingBased });
      }
      return { label: selection.session.label, bound: true };
    });
    // A preceding choice may hold the queue past this caller's deadline. The queued check above
    // still guards the binding when that earlier choice eventually finishes.
    const decided = await Promise.race([choice, cancelled])
      .finally(() => { decisionSignal.removeEventListener("abort", onAbort); });
    if ("outcome" in decided && decided.outcome !== "here") return decided;
    const callerGone = (): boolean => caller.aborted;
    const focusAbandoned = { outcome: "unavailable", message: READY_FOCUS_ABANDONED } as const;
    if (callerGone()) return focusAbandoned;
    const generation = this.#bindingGeneration;
    const focusDeadline = new AbortController();
    const focusSignal = AbortSignal.any([caller, focusDeadline.signal]);
    let cancelFocusDeadline!: CancelTimer;
    const focusExpired = new Promise<false>((resolve) => {
      cancelFocusDeadline = unrefTimer(() => {
        focusDeadline.abort();
        resolve(false);
      }, READY_FOCUS_MS);
    });
    const pageRaised = await Promise.race([
      this.focusPage("bound" in decided, focusSignal).catch(() => false),
      focusExpired,
    ]).finally(cancelFocusDeadline);
    if (callerGone()) return focusAbandoned;
    if ("outcome" in decided) return { ...decided, pageRaised };
    if (this.#bindingGeneration !== generation || this.boundSession?.sessionId !== sessionId) {
      return { outcome: "unavailable", message: "Another session was readied meanwhile, so this one is not bound now." };
    }
    return { outcome: "ready", session: { label: decided.label }, pageRaised };
  }

  /**
   * Why `ready` for `sessionId` must change nothing now, or null when the bridge is idle enough to
   * bind: stopping, a shell call holding the binding, a call in any phase or a placement (`here`
   * when it is the asking session's, `busy` otherwise), or an outstanding phone invitation.
   */
  #readyRefusal(sessionId: string): ReadyResult | null {
    if (this.#stopping) return { outcome: "unavailable", message: BRIDGE_STOPPING_REASON };
    if (this.#shell !== null && this.#shellBindingReserved()) {
      return { outcome: "unavailable", message: "A call is active in a shell session; it has to end before another session can be readied." };
    }
    const phase = this.#callPhase();
    if (phase !== "idle" || this.#callUpOrPlaced()) {
      // A deferred ring reserves its intended session while leaving the old binding in place.
      const destination = phase === "idle" ? this.#ringTarget?.session ?? this.boundSession : this.boundSession;
      return destination !== null && destination.sessionId === sessionId
        ? { outcome: "here", session: { label: destination.label }, pageRaised: false }
        : { outcome: "busy", starting: phase === "connecting" || phase === "idle", session: { label: destination?.label ?? "another session" } };
    }
    if (this.#mailbox?.holdsInvitation() === true) {
      return { outcome: "unavailable", message: "A phone link is waiting to be used; use it or cancel it on the page before readying another session." };
    }
    return null;
  }

  /**
   * What a hang-up from `surface` does, whether pressed as Hang up or agreed to by placing a call
   * elsewhere: cancels any call set-up and placement and ends the live call. It ends the call
   * only: the session's own work goes on.
   */
  async #hangUp(surface: SurfaceIdentity, replacing = false): Promise<void> {
    const idle = this.#callPhase() === "idle";
    // A leaving page can repeat its old hang-up after a new placement was made. While idle,
    // no media surface holds that placement; the terminal can still cancel it explicitly.
    if (idle && this.#placement !== null && (surface.role === "media" || surface.role === "remote-media")) return;
    const owner = this.#currentOwner();
    const ownsLiveCall = this.#live !== null && this.#callOwner === surface.id;
    // Media commit retires the drop deadline before the replacement is installed. The
    // retained identity still belongs to the phone and must take the explicit ending.
    const phone = surface.role === "remote-media";
    if (this.#finishPhoneRejoin(phone ? "phone" : "ended-from-laptop",
      phone ? "ended" : replacing ? "continued" : "revoked")) return;
    if (!idle && surface.role === "media" && owner !== null && owner !== surface.id && !ownsLiveCall) {
      throw new CommandRefusal("not-allowed-now", "Another page holds the call.");
    }
    const hadPlacement = this.#placement !== null || this.#dropped !== null;
    this.#shellDrop = null;
    this.#clearCallNotices();
    if (idle) {
      if (hadPlacement) this.#publishState();
      return;
    }
    this.#cancelSetups();
    const live = this.#live;
    if (live !== null) {
      const source = hangUpSource(surface.role);
      await this.#hangUpLive(live, source, replacing && this.#liveCall() === "phone" ? "replaced" : source);
    }
  }

  /** Releases a dropped phone's proof and pending replacement as one call ending. */
  #finishPhoneRejoin(by: CallEndedBy, disposition: RejoinDisposition): boolean {
    if (this.#mailbox?.awaitingRejoin == null && this.#retainedPhoneCall === null) return false;
    this.#mailbox?.noteCallEnded(disposition);
    const call = this.#retainedPhoneCall;
    this.#retainedPhoneCall = null;
    if (disposition === "continued" && this.#shellDrop !== null) {
      this.#shellDrop = { ...this.#shellDrop, owner: null };
    } else if (disposition !== "expired") {
      this.#shellDrop = null;
    }
    this.#cancelSetups({ phoneOnly: true });
    this.#clearCallNotices();
    this.#broadcast({ kind: "call.ended", by });
    this.#emit({ level: "info", src: "bridge", kind: "call.ended", msg: "disconnected phone call ended",
      ids: optional({ call }, true), data: { by, endsRetainedCall: true } });
    this.#publishStatus();
    return true;
  }

  /**
   * Whether `surface` holds the live call's microphone: the page that started it, or, for a call
   * on the phone, the live mailbox's own surface, the one its desired state is dispatched as. Any
   * other surface claiming `remote-media` (a local process can) is not the phone.
   */
  #holdsCallMicrophone(surface: SurfaceIdentity): boolean {
    const owner = this.#currentOwner();
    if (owner === null) return false;
    if (surface.role === "remote-media") {
      return owner.startsWith(MAILBOX_OWNER_PREFIX) && surface.id === this.#mailbox?.liveRemoteSurfaceId();
    }
    return surface.role === "media" && owner === surface.id;
  }

  /**
   * The refusal a surface gets when it acts on a call it does not hold, or null when it may. A
   * `remote-media` surface must be the phone holding the call, so a phone left over from an
   * earlier link cannot report on, mute or end the call the current phone holds. With
   * `phonesOnly`, other roles pass unchecked: a page or the terminal may mute or hang up a call
   * it does not hold.
   */
  #refusalUnlessHolding(surface: SurfaceIdentity, { phonesOnly }: { readonly phonesOnly: boolean }): CommandRefusal | null {
    if (phonesOnly && surface.role !== "remote-media") return null;
    if (this.#holdsCallMicrophone(surface)) return null;
    return new CommandRefusal("not-allowed-now", "Only the device holding the call can do this.");
  }

  /**
   * Where the call is: `connecting` while any set-up not cancelled is pending (including one that
   * will replace a live call) or its answer is unwritten. Only an answered session can be
   * `live` or `ending`.
   */
  #callPhase(): CallPhase {
    if (this.#mailbox?.awaitingRejoin != null) return "awaiting-rejoin";
    const pending = this.#pendingCall();
    if (pending !== undefined && !this.#keepsLaptopCall(pending)) return "connecting";
    if (pending?.closingLaptop === true) return "ending";
    if (this.#live === null) return "idle";
    if (this.#live === this.#awaitingAnswer?.live) return "connecting";
    return this.#closing > 0 ? "ending" : "live";
  }

  /** Whether a call is up to mute: connecting or live. */
  #callIsUp(): boolean {
    const phase = this.#callPhase();
    return phase === "connecting" || phase === "live" || phase === "awaiting-rejoin";
  }

  /**
   * Whether a phone is taking the laptop's call over: from the moment its offer reserves the call
   * until it owns the call, or its set-up fails, expires or is cancelled. The laptop's call is
   * still the one carrying audio throughout.
   */
  #phoneHandover(): PhoneHandover | null {
    const pending = this.#pendingCall();
    return pending !== undefined && this.#keepsLaptopCall(pending) ? "pending" : null;
  }

  /**
   * Who holds (or is about to hold) the call: the latest set-up still going, else the live call's
   * owner. Null when nobody does, or the owner did not identify itself.
   */
  #currentOwner(): string | null {
    const pending = this.#pendingCall();
    if (pending !== undefined && !this.#keepsLaptopCall(pending)) return pending.clientId;
    return this.#live === null && this.#mailbox?.awaitingRejoin == null ? null : this.#callOwner;
  }

  #pendingCall(): CallSetup | undefined {
    return this.#setups.findLast((setup) => setup.cancellation === undefined);
  }

  /** The laptop keeps its microphone and controls until the phone can take over. */
  #keepsLaptopCall(setup: CallSetup): boolean {
    return setup.closingLaptop || (setup.clientId?.startsWith(MAILBOX_OWNER_PREFIX) === true && this.#liveCall() === "laptop");
  }

  #callMedia(): CallMedia | null {
    if (this.#callPhase() === "idle") return null;
    return this.#currentOwner()?.startsWith(MAILBOX_OWNER_PREFIX) === true ? "phone" : "laptop";
  }

  /** Keeps a refused startup endpoint distinct from a mailbox that was never configured. */
  #requireMailbox(): MailboxService {
    if (this.#mailbox === null) {
      const message = this.#opts.config.mailboxEndpointInvalid ? INVALID_MAILBOX_ENDPOINT : "Remote links are not configured.";
      throw new CommandRefusal("unavailable", message);
    }
    return this.#mailbox;
  }

  /**
   * Whether a TCP connection may use the bridge: only the bridge's own user may, on platforms that
   * can say whose connection it is. Elsewhere every account that reaches the port is admitted.
   */
  async #admitPeer(socket: Socket): Promise<boolean> {
    const uid = process.getuid?.();
    if (uid === undefined || !peerOwnerSupported(process.platform)) return true;
    const { remoteAddress, localAddress, remotePort: peerPort, localPort: bridgePort } = socket;
    // The lookup names a connection by its ports, both ends on 127.0.0.1. From any other address of
    // this machine another account can reuse the port of the user's own open connection.
    if (remoteAddress !== LOOPBACK_ADDRESS || localAddress !== LOOPBACK_ADDRESS) return false;
    if (peerPort === undefined || bridgePort === undefined) return false;
    const ask = this.#opts.peerIsSameUser ?? peerIsSameUser;
    return ask({ peerPort, bridgePort }, { platform: process.platform, uid });
  }

  /**
   * Issues the existing single-use invitation without changing the bound session. Both mint
   * capabilities share configuration, busy-call refusal and the mailbox's lifetime rules.
   * The link returns only to the capability's connection, never through bridge state or events.
   */
  async #mintRemoteLink(user: string | null, current?: () => boolean, signal?: AbortSignal, commit?: InvitationCommit, startOnOpen = false): Promise<{ id: string; link: string; expiresAt: string }> {
    const mailbox = this.#requireMailbox();
    try {
      const generation = this.#bindingGeneration;
      const stillBound = current ?? (() => this.#bindingGeneration === generation && this.#shell?.closed !== true);
      const { id, link, expiresAt } = await mailbox.mint(user, stillBound, signal, commit, startOnOpen);
      return { id, link, expiresAt };
    } catch (err) {
      if (err instanceof CommandRefusal) throw err;
      if (err instanceof MailboxBusyError) throw new CommandRefusal("not-allowed-now", "A phone already holds the call.");
      const failure = describeLinkFailure(err);
      this.#lastMintFailure = failure.cause;
      throw new CommandRefusal("failed", failure.message, failure.cause);
    }
  }

  /** What each surface command does; see the architecture plan's Task 10 handler table. */
  #commandHandlers(): CommandHandlers {
    return {
      "call.start": async (surface, { sdpOffer, user, bindingGeneration, ring }, response) => {
        // Call consent applies to the binding at the press. A session can retire before that
        // change reaches the page, so check the live binding before synchronously reserving the call.
        const currentGeneration = this.#shell !== null || this.boundSession !== null ? this.#bindingGeneration : null;
        if (bindingGeneration !== currentGeneration) {
          throw new CommandRefusal("not-allowed-now", "The selected session changed. Press Call again.");
        }
        // Check at the billable boundary, even if a suspended tab still displays Call or
        // the expiry timer has not yet run. A pickup applies only to the ring it displayed.
        const placement = this.#placement;
        const waiting = placement?.status === "waiting";
        if (surface.host !== "page" || (waiting !== (ring !== undefined)) ||
            (waiting && (placement.id !== ring || this.#placementBindingGeneration !== this.#bindingGeneration ||
              Date.now() >= (placement.expiresAt ?? 0)))) {
          throw new CommandRefusal("not-allowed-now", "Press Start call on the companion page to answer a current ring.");
        }
        try {
          const target = this.#ringTarget;
          if (target !== null) {
            this.#requirePlacementAllowed();
            if (response?.signal.aborted === true || this.#callPhase() !== "idle" || !target.current() ||
                (target.session.sessionId !== null && this.#sessionReports.isRetired(target.session.sessionId))) {
              throw new CommandRefusal("not-allowed-now", "The ringing session is no longer available.");
            }
            this.bindSession(target.session, { listingBased: target.listingBased, acceptingRing: true });
          }
          const { sdpAnswer } = await this.createVoiceSession({ sdpOffer, clientId: surface.id, userName: user ?? null }, response);
          return { sdpAnswer };
        } catch (err) {
          if (err instanceof CommandRefusal) throw err;
          if (err instanceof VoiceUnavailableError) throw new CommandRefusal("unavailable", err.message);
          if (err instanceof CallSetupCancelledError || err instanceof BridgeStoppingError) {
            throw new CommandRefusal("not-allowed-now", err.message);
          }
          throw new CommandRefusal("failed", err instanceof OpenAiCreateError || err instanceof VoiceCreateTimeoutError ? err.message : "The call couldn't start. Try again.");
        }
      },
      // The device holding the mic has already acted on its own mute, so while a call is up the
      // bridge records it and never refuses it; a mute from another surface is the same change,
      // and the mic holder applies it from state.
      "call.setMuted": (surface, { muted }) => {
        if (this.#callIsUp()) {
          const refusal = this.#refusalUnlessHolding(surface, { phonesOnly: true });
          if (refusal !== null) return Promise.reject(refusal);
          this.#recordMute(muted);
        }
        else muteWithNoCall();
        return Promise.resolve(undefined);
      },
      // Only the microphone holder can report its hardware state for this call.
      "call.reportMicrophone": (surface, { lost }) => {
        if (this.#callPhase() !== "live") return Promise.resolve(undefined);
        const refusal = this.#refusalUnlessHolding(surface, { phonesOnly: false });
        if (refusal !== null) return Promise.reject(refusal);
        this.#emit({ level: "info", src: "bridge", kind: "call.microphone", msg: lost ? "microphone lost" : "microphone restored", data: { lost } });
        if (!this.#callHasCues) this.#delegation.onLegacyMicrophoneReport(lost);
        return Promise.resolve(undefined);
      },
      "call.hangUp": async (surface) => {
        if (this.#callPhase() !== "idle") {
          const refusal = this.#refusalUnlessHolding(surface, { phonesOnly: true });
          if (refusal !== null) throw refusal;
        }
        await this.#hangUp(surface);
        return undefined;
      },
      "conversation.end": () => {
        this.#shellDrop = null;
        this.#delegation.endConversation();
        return Promise.resolve(undefined);
      },
      "remoteLink.cancel": async (_surface, { id }) => {
        const mailbox = this.#requireMailbox();
        try {
          await mailbox.cancel(id);
        } catch (err) {
          if (err instanceof MailboxNotPendingError) throw new CommandRefusal("not-allowed-now", err.message);
          throw err;
        }
        return undefined;
      },
      "remoteLink.mint": (_surface, { user }) => this.#mintRemoteLink(user ?? null, undefined, undefined, undefined, true),
      "remoteLink.mintForSession": async (surface, { sessionId }) => {
        const signal = AbortSignal.timeout(15_000);
        const generation = await this.#choosingSession(async () => {
          signal.throwIfAborted();
          if (this.#stopping) throw new CommandRefusal("not-allowed-now", BRIDGE_STOPPING_REASON);
          this.#authorizeSessionBind(surface, sessionId);
          if (this.#callUpOrPlaced() && this.boundSession === null) {
            throw new CommandRefusal("not-allowed-now", "A call is already active without a bound session; hang it up before choosing this session.");
          }
          this.#requireMailbox();
          if (this.boundSession?.sessionId !== sessionId) {
            const selection = await this.#selectSessionForAction(sessionId).catch((err: unknown) => {
              // Shared selection can refuse before it returns; this action's retry must name
              // the typed invitation command, while Call retains its own retry instruction.
              if (err instanceof CommandRefusal && err.reason === "not-allowed-now" && err.message === "This session changed. Press Call in the session you want.") {
                throw new CommandRefusal("not-allowed-now", "This session changed. Type /agentvox:link in the session you want.");
              }
              throw err;
            });
            signal.throwIfAborted();
            if (!selection.current()) throw new CommandRefusal("not-allowed-now", "This session changed. Type /agentvox:link in the session you want.");
            this.#bindResolvedForSurface(surface, sessionId, selection.session,
              { listingBased: selection.listingBased, moduleReported: !selection.listingBased });
          }
          return this.#bindingGeneration;
        });
        const current = (): boolean => this.#bindingGeneration === generation && this.boundSession?.sessionId === sessionId;
        return this.#mintRemoteLink(null, current, signal, (install) => this.#choosingSession(() => {
          signal.throwIfAborted();
          if (!current()) throw new CommandRefusal("not-allowed-now", "This session changed. Type /agentvox:link in the session you want.");
          return install();
        }), true);
      },
      "page.focus": async () => ({ focused: await this.focusPage(this.#placement?.status === "waiting" ? "placement" : false) }),
      "call.reportPeer": (surface, { connection, ice }) => {
        // The call this surface holds, if any: another page's call is not this report's.
        const heldCall = this.#live !== null && this.#callOwner === surface.id ? this.#live.sessionId : null;
        const verdict = this.#peerReports.admit(heldCall ?? NO_CALL_KEY, surface.id, `${connection}/${ice}`);
        const ids = { surface: surface.id, ...optional({ call: heldCall }, true) };
        // Recorded with only the ids named here: the sink's usual scope (the live call, the bound
        // session) belongs to the bridge's call, not to what this page says about its own.
        const record: EventSink = (event) => {
          this.#opts.emit?.(event);
        };
        if (verdict.outcome === "logged") {
          record({
            level: "info",
            src: "surface",
            kind: "page.peer-state",
            msg: `page ${surface.id} peer connection ${connection}, ice ${ice}`,
            ids,
            data: { connection, ice },
          });
        } else if (verdict.firstOverLimit) {
          record({
            level: "warn",
            src: "surface",
            kind: "page.peer-reports-limited",
            msg: `page ${surface.id} sent more than ${String(PEER_REPORTS_LOGGED_PER_CALL)} peer reports for one call; the rest are not logged`,
            ids,
            data: { limit: PEER_REPORTS_LOGGED_PER_CALL },
          });
        }
        return Promise.resolve({ outcome: verdict.outcome });
      },
      "session.bind": (surface, { sessionId }) =>
        this.#choosingSession(async () => {
          this.#authorizeSessionBind(surface, sessionId);
          const selection = await this.#resolveForSurface(sessionId);
          if (!selection.current()) throw new CommandRefusal("not-allowed-now", "This session changed. Press Call in the session you want.");
          this.#bindResolvedForSurface(surface, sessionId, selection.session);
          return undefined;
        }),
      "call.place": (surface, { sessionId, replacing }) =>
        this.#choosingSession(() => this.#placeCall(surface, sessionId, replacing)),
    };
  }

  /**
   * Commits a resolved user choice through the shared binding guard for Call, session.bind and
   * the phone-link command. An accepted phone offer can claim its session while lookup yields,
   * so authority is checked again immediately before the binding changes. Call resolves before
   * ending any call the person agreed to replace, then uses this same commit.
   */
  #bindResolvedForSurface(surface: SurfaceIdentity, sessionId: string, session: BoundSession, context?: { readonly moduleReported?: boolean; readonly listingBased?: boolean }): void {
    this.#authorizeSessionBind(surface, sessionId);
    this.bindSession(session, { ...context, surfaceId: surface.id });
  }

  /**
   * The one place the bridge decides whether `surface` may bind session `sessionId`, after the
   * allow list's role check has passed. The bridge cannot tell a person's press from a local
   * process claiming the role (see `allow-list.ts`), so it does not judge the surface. It refuses
   * one thing: moving a call. While a call is up or placed for the bound session, a bind to any
   * other session is refused; ending that call first is the person's choice, made through
   * `call.place`'s question or Hang up. A stricter rule refuses here and nowhere else.
   */
  #authorizeSessionBind(_surface: SurfaceIdentity, sessionId: string): void {
    const bound = this.boundSession;
    if (this.#mailbox?.awaitingRejoin != null && bound !== null && bound.sessionId !== sessionId) {
      throw new CommandRefusal("not-allowed-now",
        `The phone is reconnecting in ${bound.label}; hang it up before binding another session.`);
    }
    if (this.#shell !== null && this.#shellBindingReserved()) {
      throw new CommandRefusal("not-allowed-now", "A call is active in the shell session; hang it up before binding another session.");
    }
    if (!this.#callUpOrPlaced() || bound === null || bound.sessionId === sessionId) return;
    throw new CommandRefusal(
      "not-allowed-now",
      `A call is ${this.#callPhase() === "live" ? "up" : "starting"} in ${bound.label}; hang it up before binding another session.`,
    );
  }

  /** Sends a surface event to every connected surface. */
  #broadcast(event: SurfaceEventBody): void {
    this.#surfaces.broadcastEvent(event);
  }

  /** The bound session's id and, when inherited, the stable identity of the current call. */
  #scopeIds(inheritCall: boolean): CorrelationIds {
    const session = this.#shell?.id ?? this.#adapter?.session.sessionId ?? null;
    const call = !inheritCall ? null : this.#live === null
      ? this.#endingCall ?? this.#retainedPhoneCall
      : this.#correlatedCalls.get(this.#live) ?? this.#live.sessionId;
    return { ...(session === null ? {} : { session }), ...(call === null ? {} : { call }) };
  }
}

/** Identifies the health response of a bridge predating the private socket, without changing it. */
async function olderBridgeAnswers(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}${HEALTH_PATH}`, { signal: AbortSignal.timeout(500), redirect: "error" });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return isRecord(body) && body["ok"] === true && typeof body["version"] === "string" && typeof body["run"] === "string";
  } catch {
    return false;
  }
}

/** Grace period for active HTTP requests, so an unfinished upload cannot hold shutdown open. */
const HTTP_DRAIN_TIMEOUT_MS = 500;

/** Stops accepting connections and waits for the listener to close after a bounded HTTP drain. */
function closeServer(server: HttpServer | null): Promise<void> {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve) => {
    const deadline = setTimeout(() => {
      server.closeAllConnections();
    }, HTTP_DRAIN_TIMEOUT_MS);
    server.close(() => {
      clearTimeout(deadline);
      resolve();
    });
  });
}

/** Human label for a session when only its working directory is known. */
export function labelForCwd(cwd: string): string {
  return basename(cwd) || cwd;
}

/**
 * The agreeing answer to a stop, naming what the shell call may not have heard when its closing
 * notice or a late refusal was not confirmed before the call was hung up.
 */
function stoppingAnswer(told: NoticeOutcome | null): StopBridgeResponse {
  if (told === null || told.confirmed) return { ok: true, outcome: "stopping", pid: process.pid };
  return { ok: true, outcome: "stopping", pid: process.pid, unconfirmed: told.unconfirmed };
}
