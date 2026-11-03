/**
 * `AgentVoxServer` assembles the whole Agent Vox bridge into one process: the HTTP surface (companion
 * page, hook endpoints, MCP tool proxy, `/api/*`), the bound Claude Code session, the live
 * GPT-Live session, the {@link DelegationRouter} that connects them, and (when a bucket is
 * configured) the {@link MailboxService} that lets a phone join a call through S3.
 *
 * Responsibilities and boundaries:
 *  - Owns connection state (which Claude session is bound, whether voice is up) and publishes a
 *    merged {@link ServerStatus} to the browser, and the surface contract's revisioned
 *    `BridgeState` through its {@link BridgeStateStore}.
 *  - Handles surface commands (`bridge/commands.ts` dispatches them): what each command does to
 *    the call, the mute and the conversation is decided here, in one handler per command.
 *  - Delegates every cross-party decision to the router; this module only wires events.
 *  - Binds one Claude session at a time; a later `bind` replaces the earlier one.
 *  - Chooses one delivery path per spoken request: the bound session's own plugin pulls it (see
 *    `claude/request-handoff.ts`) when that plugin is polling; otherwise it is posted to the
 *    session's inbox socket. Never both, so a request cannot run twice.
 *  - Holds no user name of its own: each call names its user (or not) when it starts.
 *  - Speaks for the bound session only: a `say` or hook from any other session is acknowledged
 *    and ignored (the plugin's hooks and the `say` tool are active in every session where they are
 *    enabled, which for a user-scope install is every session of that user).
 *  - Carries one call at a time: call set-ups run one after another, and the latest start
 *    replaces the call before it, so no GPT-Live session is ever left running unowned.
 */
import { readFile } from "node:fs/promises";
import { deriveBridgeState } from "./bridge/derive-state.js";
import { CommandDispatcher, CommandRefusal, type CommandHandlers } from "./bridge/commands.js";
import { BridgeStateStore } from "./bridge/state-store.js";
import type { Server as HttpServer } from "node:http";
import { basename, join, resolve } from "node:path";
import { registerHookRoutes } from "./claude/hooks-receiver.js";
import { postToSession } from "./claude/inbox.js";
import { RequestHandoff } from "./claude/request-handoff.js";
import { execRunCommand } from "./claude/run-command.js";
import { focusPage } from "./host/browser-tabs.js";
import { sendEscape } from "./claude/interrupt.js";
import { watchSessionPresence, type WatchPresenceOptions } from "./claude/session-presence.js";
import { boundSessionFromEnv, resolveSession, SessionResolutionError } from "./claude/sessions.js";
import type { ServerConfig } from "./config.js";
import { DelegationRouter } from "./core/delegation-router.js";
import { HookArrivals } from "./observability/hook-arrivals.js";
import type { BindRequest, SayCall } from "./http/api.js";
import { VoiceUnavailableError, registerApiRoutes } from "./http/api.js";
import { registerCommandRoutes } from "./http/commands-api.js";
import { SurfacePolling } from "./http/surface-polling.js";
import { SurfaceSocket } from "./http/surface-socket.js";
import { registerRequestRoutes } from "./http/requests-api.js";
import { Router } from "./http/router.js";
import { LiveVoiceSession, type LiveSessionDeps } from "./openai/live-session.js";
import { MailboxBusyError, MailboxService, type LiveCall } from "./mailbox/mailbox.js";
import { newRunId } from "./observability/event-log.js";
import type { EmitInput, EventKind, EventSink } from "./observability/events.js";
import { createS3Store, type MailboxStore } from "./mailbox/s3-store.js";
import { buildInstructions } from "./openai/prompt.js";
import type {
  BridgeState,
  CorrelationIds,
  CallMedia,
  CallPhase,
  SayOutcome,
  ServerStatus,
  SpokenRequest,
  SurfaceEventBody,
  SurfaceIdentity,
  VoiceCallRequest,
  VoiceCommand,
} from "@agtvox/contracts";
import type { BoundSession } from "./claude/bound-session.js";
import type { ClaudeEvent } from "./claude/events.js";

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
  /** How the bound session's presence is checked; the real system calls when omitted. */
  readonly presence?: WatchPresenceOptions;
  /**
   * Storage seam of the remote-link mailbox, used only when `config.mailbox` turns remote links
   * on; the S3 bucket that config names when omitted (tests replace it).
   */
  readonly mailboxStore?: MailboxStore;
  /**
   * How a surface's `session.bind` names a session: resolves its id to the live session the
   * bridge would bind, or throws {@link SessionResolutionError} when there is none. The real
   * `claude agents` lookup (exact id before the bridge's working directory) when omitted; tests
   * replace it.
   */
  readonly resolveBoundSession?: (sessionId: string) => Promise<BoundSession>;
}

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

/** The agent platform the bridge's bound session runs on, as the bridge state names it. */
const AGENT_PLATFORM = "claude-code";

/**
 * A call set-up that a hang-up cancelled: the session it opened (if any) was closed at once, and
 * the call it was for will not start.
 */
export class CallSetupCancelledError extends Error {
  constructor() {
    super("The call was hung up while it was being set up.");
    this.name = "CallSetupCancelledError";
  }
}

/** One requested call set-up, from the request until its session opens or it fails. */
interface CallSetup {
  /** The page (or mailbox phone) that asked for the call, which will own it. */
  readonly clientId: string | null;
  /** Set by a hang-up that arrived before the set-up finished. */
  cancelled: boolean;
}

/**
 * What `call.setMuted` does when no call is up (architecture review C3): it is acknowledged with
 * nothing changed. There is no mic to record a mute for, and a media surface never sees its own
 * mute refused. Refusing it instead would be one line here:
 * `throw new CommandRefusal("not-allowed-now", "No call is up to mute.")`.
 */
function muteWithNoCall(): void {
  // Acknowledged, nothing to record.
}

/**
 * Whether a hang-up has cancelled `setup` by now. A function rather than a property read, since a
 * hang-up can cancel it while its set-up awaits OpenAI.
 */
function wasCancelled(setup: CallSetup): boolean {
  return setup.cancelled;
}

export class AgentVoxServer {
  readonly #opts: AgentVoxServerOptions;
  /**
   * Records an event with the ids the bridge has in scope added: the bound session and the live
   * call. Ids the event names itself win (a `say` from another session names that session).
   */
  readonly #emit: EventSink = <K extends EventKind>(event: EmitInput<K>): void => {
    const ids: CorrelationIds = { ...this.#scopeIds(), ...event.ids };
    this.#opts.emit?.(Object.keys(ids).length === 0 ? event : { ...event, ids });
  };
  readonly #router = new Router({ emit: this.#emit });
  /** Port actually bound, known once {@link listen} resolves; the page's address derives from it. */
  #port: number | null = null;
  /** Surface (the page's id, or a mailbox phone's prefixed id) that owns the live call, when known. */
  #callOwner: string | null = null;
  /** Pending hang-up after the owning page's socket vanished; cancelled if it reconnects. */
  #ownerGoneTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #delegation: DelegationRouter;
  /** Reports hook arrivals as events, rate-limiting sessions other than the bound one. */
  readonly #hookArrivals = new HookArrivals({ emit: (event) => { this.#emit(event); } });
  /** Present only when a mailbox bucket is configured; mints remote links and answers phones. */
  readonly #mailbox: MailboxService | null;
  #http: HttpServer | null = null;
  #bound: BoundSession | null = null;
  /** Whether the terminal asked for the microphone to be muted; reset per call. */
  #muted = false;
  #live: LiveVoiceSession | null = null;
  #hooksSeen = false;
  /** Spoken requests held for the bound session's plugin to claim. */
  readonly #handoff = new RequestHandoff();
  /** When each request still held for the plugin was offered, so the log can say how long a claim took. */
  readonly #offeredAt = new Map<string, number>();
  /** Whether the bound session is still running; see `claude/session-presence.ts`. */
  #sessionReachable = false;
  /** Stops watching the bound session's presence; set while a session is bound. */
  #stopPresence: (() => void) | null = null;
  /**
   * Settles once every call set-up started so far has finished (succeeded or failed). Each new
   * set-up waits on it, so set-ups never overlap.
   */
  #callSetups: Promise<unknown> = Promise.resolve();
  /** Call set-ups requested and not yet finished, oldest first; the call is `connecting` while any is not cancelled. */
  readonly #setups: CallSetup[] = [];
  /** How many hang-ups are waiting for the live session to close; the call is `ending` meanwhile. */
  #closing = 0;
  /** The surface contract's state, revisioned; see `bridge/state-store.ts`. */
  readonly #stateStore: BridgeStateStore;
  readonly #dispatcher: CommandDispatcher;
  /** The surfaces' WebSocket at `/api/surface`. */
  readonly #surfaces: SurfaceSocket;

  constructor(opts: AgentVoxServerOptions) {
    this.#opts = opts;
    this.#delegation = new DelegationRouter({
      deliverRequest: async (request) => {
        const bound = this.#bound;
        if (bound === null) throw new Error("no Claude Code session is bound");
        if (bound.sessionId !== null && this.#handoff.isAttached(bound.sessionId)) {
          this.#handoff.offer(request);
          this.#offeredAt.set(request.id, Date.now());
          const waiting = this.#handoff.pendingCount;
          this.#emit({
            level: "info",
            src: "bridge",
            kind: "request.offered",
            msg: `offered to the session's plugin (${String(waiting)} waiting to be claimed)`,
            ids: { request: request.id },
            data: { waiting },
          });
          return;
        }
        await this.#postToInbox(bound, request.text, { request: request.id });
        this.#emit({
          level: "info",
          src: "bridge",
          kind: "request.posted",
          msg: "posted to the inbox socket (no plugin polling)",
          ids: { request: request.id },
          data: {},
        });
      },
      withdrawRequest: (requestId) => {
        const offeredAt = this.#offeredAt.get(requestId);
        this.#offeredAt.delete(requestId);
        if (this.#handoff.withdraw(requestId)) {
          const unclaimedMs = offeredAt === undefined ? null : Date.now() - offeredAt;
          this.#emit({
            level: "info",
            src: "bridge",
            kind: "request.withdrawn",
            msg: `withdrawn before any claim${unclaimedMs === null ? "" : ` after ${String(unclaimedMs)} ms unclaimed`}`,
            ids: { request: requestId },
            data: { unclaimedMs },
          });
        }
      },
      postToClaude: async (text) => {
        const bound = this.#bound;
        if (bound === null) throw new Error("no Claude Code session is bound");
        await this.#postToInbox(bound, text, null);
      },
      sendVoice: (command: VoiceCommand) => {
        if (this.#live === null) return false;
        this.#live.send(command);
        return true;
      },
      interruptClaude: async () => {
        const bound = this.#bound;
        if (bound === null) return false;
        return sendEscape(bound.interrupt);
      },
      hangUp: () => this.#endVoiceForAgent(),
      ui: (event) => {
        this.#broadcast(event);
      },
      onStatusChanged: () => {
        this.#publishStatus();
      },
      emit: this.#emit,
      logTranscript: opts.config.logTranscript,
    });

    const mailboxConfig = opts.config.mailbox;
    const mailbox =
      mailboxConfig === null
        ? null
        : new MailboxService({
            store: opts.mailboxStore ?? createS3Store(mailboxConfig),
            // Read at mint time, so a page rebuilt while the bridge runs is picked up.
            pageHtml: () => readFile(join(opts.publicDir, "remote.html")),
            answerOffer: async (call) =>
              (await this.createVoiceSession({ ...call, clientId: `${MAILBOX_OWNER_PREFIX}${call.clientId}` })).sdpAnswer,
            liveCall: () => this.#liveCall(),
            bridgeStatus: () => this.status(),
            phoneMuted: (muted) => {
              this.setMuted(muted);
            },
            handOver: () => this.#moveCallToPhone(),
            abortCall: () => this.endVoice(null).then(() => undefined),
            onChanged: () => {
              this.#publishStatus();
            },
            emit: this.#emit,
          });
    this.#mailbox = mailbox;
    this.#stateStore = new BridgeStateStore(this.#deriveState(), opts.run ?? newRunId());
    this.#dispatcher = new CommandDispatcher({
      handlers: this.#commandHandlers(),
      currentRev: () => this.#stateStore.rev,
      emit: this.#emit,
    });
    this.#surfaces = new SurfaceSocket({
      store: this.#stateStore,
      dispatch: (surface, command, transport) => this.#dispatcher.dispatch(surface, command, transport),
      emit: this.#emit,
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

    this.#surfaces.register(this.#router);
    registerHookRoutes(this.#router, {
      isBoundSession: (sessionId, cwd) => this.#isBoundSession(sessionId, cwd),
      onEvent: (event) => {
        this.#onClaudeEvent(event);
      },
      emit: this.#emit,
      onHookReceived: (hook, sessionId, bound) => {
        this.#hookArrivals.record(hook, sessionId, bound);
      },
    });
    registerRequestRoutes(this.#router, {
      isBoundSession: (sessionId) => this.#isBoundSessionStrict(sessionId),
      claimRequest: (sessionId) => (this.#isBoundSessionStrict(sessionId) ? this.#claimRequest(sessionId) : null),
      onEvent: (event) => {
        this.#onClaudeEvent(event);
      },
    });
    registerApiRoutes(this.#router, {
      getStatus: () => this.status(),
      say: (call) => this.#say(call),
      bind: (request) => this.bind(request),
      endVoice: (clientId) => this.endVoice(clientId),
      focusPage: () => this.focusPage(),
      setMuted: (muted) => this.setMuted(muted),
    });
    const polling = new SurfacePolling({
      store: this.#stateStore,
      dispatch: (surface, command, transport) => this.#dispatcher.dispatch(surface, command, transport),
    });
    polling.registerSnapshot(this.#router);
    registerCommandRoutes(this.#router, {
      dispatch: (surface, command, transport) => this.#dispatcher.dispatch(surface, command, transport),
      polling,
    });
    this.#router.serveStatic(opts.publicDir);
  }

  /** The surface contract's published state, with its run and revision. */
  get stateStore(): BridgeStateStore {
    return this.#stateStore;
  }

  /** Current merged status snapshot. */
  status(): ServerStatus {
    const bound = this.#bound;
    return {
      boundSession: bound ? { label: bound.label, cwd: bound.cwd, sessionId: bound.sessionId } : null,
      sessionReachable: bound !== null && this.#sessionReachable,
      voiceConnected: this.#live !== null,
      voiceMuted: this.#live !== null && this.#muted,
      hooksSeen: this.#hooksSeen,
      mailbox: this.#mailbox?.status() ?? null,
      ...this.#delegation.status(),
    };
  }

  /** Binds (or re-binds) the server to a Claude Code session described by the `/voice` command. */
  async bind(request: BindRequest): Promise<ServerStatus> {
    const session = await boundSessionFromEnv(
      {
        CLAUDE_CODE_MESSAGING_SOCKET: request.socketPath,
        CLAUDE_CODE_MESSAGING_TOKEN: request.token ?? undefined,
      },
      {
        ...(request.sessionId !== null ? { sessionId: request.sessionId } : {}),
        ...(request.cwd !== null ? { cwd: request.cwd } : {}),
      },
    );
    this.bindSession(session);
    return this.status();
  }

  /**
   * Binds an already-resolved session (CLI `--session` path). `context.surfaceId` is given when a
   * surface commanded the bind: the event then names that surface and omits the socket path.
   */
  bindSession(session: BoundSession, context?: { readonly surfaceId: string }): void {
    this.#bound = session;
    this.#hooksSeen = false;
    // Requests held for the previous session's plugin must not reach the new one.
    this.#handoff.clear();
    this.#offeredAt.clear();
    this.#delegation.onSessionBound();
    this.#watchPresence(session);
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
            ids: { surface: context.surfaceId },
            data: { label: session.label, interrupt: session.interrupt.kind },
          }),
    });
    this.#publishStatus();
  }

  /**
   * Keeps {@link ServerStatus.sessionReachable} current for `session` until another bind or
   * {@link close}. A fresh bind starts reachable: binding has just found the session.
   */
  #watchPresence(session: BoundSession): void {
    this.#stopPresence?.();
    this.#sessionReachable = true;
    this.#stopPresence = watchSessionPresence(session.socketPath, (reachable) => {
      if (this.#bound?.socketPath !== session.socketPath) return;
      this.#sessionReachable = reachable;
      this.#emit({
        level: reachable ? "info" : "warn",
        src: "bridge",
        kind: "session.reachability",
        msg: `session ${session.label} is ${reachable ? "reachable again" : "no longer reachable"}`,
        data: { label: session.label, reachable },
      });
      if (!reachable) this.#delegation.onSessionUnreachable();
      this.#publishStatus();
    }, this.#opts.presence ?? {});
  }

  get boundSession(): BoundSession | null {
    return this.#bound;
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
      const error = err instanceof Error ? err.message : String(err);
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
   * started) is ignored. Without one, the terminal ends whatever call is live.
   */
  async endVoice(clientId: string | null = null): Promise<boolean> {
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
    await this.#hangUpLive(live, clientId === null ? "terminal" : "page");
    return true;
  }

  /** Ends `live` at a person's request, from the terminal (or another surface) or the page holding it. */
  async #hangUpLive(live: LiveVoiceSession, by: "terminal" | "page"): Promise<void> {
    this.#broadcast({ kind: "call.ended", by: "terminal" });
    this.#emit({
      level: "info",
      src: "bridge",
      kind: "call.ended",
      msg: by === "terminal" ? "voice session ended from the terminal" : "voice session ended by its page",
      data: { by },
    });
    await this.#closeLive(live);
  }

  /** Closes `live`, showing the call as `ending` until it has. */
  async #closeLive(live: LiveVoiceSession): Promise<void> {
    this.#closing += 1;
    this.#publishState();
    try {
      await live.close();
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
    const live = this.#live;
    if (live === null) return;
    this.#broadcast({ kind: "call.ended", by: "agent" });
    this.#emit({
      level: "info",
      src: "bridge",
      kind: "call.ended",
      msg: "voice session ended by the voice agent at the user's request",
      data: { by: "agent" },
    });
    await this.#closeLive(live);
  }

  /** Who holds the live call: nobody, a laptop page (or the terminal), or a phone via the mailbox. */
  #liveCall(): LiveCall {
    if (this.#live === null) return "none";
    return this.#callOwner?.startsWith(MAILBOX_OWNER_PREFIX) === true ? "phone" : "laptop";
  }

  /**
   * Ends the laptop's call because a phone is taking it over: the page is told the call moved,
   * then the session is closed so the phone's session can start. A no-op unless the laptop holds
   * the call.
   */
  async #moveCallToPhone(): Promise<void> {
    const live = this.#live;
    if (live === null || this.#liveCall() !== "laptop") return;
    this.#broadcast({ kind: "call.ended", by: "moved-to-phone" });
    this.#emit({ level: "info", src: "bridge", kind: "call.moved-to-phone", msg: "voice session moving to the phone", data: {} });
    await this.#closeLive(live);
  }

  /**
   * The page owning the call lost its last surface socket. A reload or a brief network blip
   * reconnects within moments, so the call is only hung up after a grace period.
   */
  #pageGone(clientId: string): void {
    if (clientId.startsWith(MAILBOX_OWNER_PREFIX)) return;
    if (this.#live === null || this.#callOwner !== clientId) return;
    this.#clearOwnerGoneTimer();
    this.#ownerGoneTimer = setTimeout(() => {
      this.#ownerGoneTimer = null;
      if (this.#live === null || this.#callOwner !== clientId || this.#pagePresent(clientId)) return;
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "call.page-gone",
        msg: "the page holding the call is gone; hanging up",
        ids: { surface: clientId },
        data: {},
      });
      void this.endVoice();
    }, PAGE_GONE_GRACE_MS);
    this.#ownerGoneTimer.unref();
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
    if (this.#ownerGoneTimer !== null) clearTimeout(this.#ownerGoneTimer);
    this.#ownerGoneTimer = null;
  }

  /**
   * Starts the call a page (or a phone, through the mailbox) asked for: exchanges its SDP offer
   * for a GPT-Live session addressed to the call's user, and wires the session's events.
   *
   * A start that arrives while another call is still being set up (a page reloaded mid-connect,
   * two tabs, a phone racing the laptop) waits for that set-up to finish and then replaces its
   * call, exactly as a start after it would. The latest start wins; none is refused, because the
   * newest request is the one a person is still looking at.
   *
   * The new call starts unmuted: a mute recorded from the request on is kept and applied when its
   * session opens. A hang-up before the set-up finishes cancels it ({@link CallSetupCancelledError}).
   */
  createVoiceSession(call: VoiceCallRequest): Promise<{ sdpAnswer: string; sessionId: string }> {
    const setup: CallSetup = { clientId: call.clientId, cancelled: false };
    this.#setups.push(setup);
    this.#muted = false;
    this.#publishStatus();
    const started = this.#callSetups.then(() => this.#startVoiceSession(call, setup));
    this.#callSetups = started.catch(() => undefined);
    return started;
  }

  /** One call set-up; never runs concurrently with another (see {@link createVoiceSession}). */
  async #startVoiceSession(call: VoiceCallRequest, setup: CallSetup): Promise<{ sdpAnswer: string; sessionId: string }> {
    try {
      return await this.#openVoiceSession(call, setup);
    } finally {
      this.#forgetSetup(setup);
      this.#publishState();
    }
  }

  #forgetSetup(setup: CallSetup): void {
    const index = this.#setups.indexOf(setup);
    if (index !== -1) this.#setups.splice(index, 1);
  }

  /** Marks every call set-up requested so far cancelled; each closes its session as soon as it opens. */
  #cancelSetups(): void {
    for (const setup of this.#setups) setup.cancelled = true;
    this.#publishState();
  }

  async #openVoiceSession(call: VoiceCallRequest, setup: CallSetup): Promise<{ sdpAnswer: string; sessionId: string }> {
    const { sdpOffer, clientId, userName } = call;
    if (setup.cancelled) throw new CallSetupCancelledError();
    const apiKey = this.#opts.config.openaiApiKey;
    if (apiKey === null || apiKey === "") {
      throw new VoiceUnavailableError("OPENAI_API_KEY is not set; add it to .env and restart");
    }
    if (this.#live !== null) {
      this.#emit({ level: "info", src: "bridge", kind: "call.replaced", msg: "closing previous voice session", data: {} });
      await this.#live.close();
      this.#live = null;
    }
    const bound = this.#bound;
    const createStartedAt = Date.now();
    const live = await LiveVoiceSession.create({
      apiKey,
      projectId: this.#opts.config.openaiProjectId,
      model: this.#opts.config.liveModel,
      voice: this.#opts.config.voice,
      instructions: buildInstructions({
        userName,
        sessionLabel: bound?.label ?? "Claude Code",
        cwd: bound?.cwd ?? null,
      }),
      sdpOffer,
    }, this.#opts.liveSessionDeps);
    if (wasCancelled(setup)) {
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "call.setup-cancelled",
        msg: `voice session ${live.sessionId} opened after its call was hung up; closing it`,
        ids: { call: live.sessionId, ...(clientId === null ? {} : { surface: clientId }) },
        data: {},
      });
      await live.close();
      throw new CallSetupCancelledError();
    }
    this.#live = live;
    if (this.#muted) this.#mirrorMute(live, true);
    this.#callOwner = clientId;
    this.#clearOwnerGoneTimer();
    // The session's 0 ms is (close enough to) now: the SDP exchange just completed.
    this.#delegation.onVoiceStarted(Date.now(), userName);
    live.on("started", () => {
      const sinceCreateMs = Date.now() - createStartedAt;
      this.#emit({
        level: "info",
        src: "voice",
        kind: "voice.ready",
        msg: `voice session ${live.sessionId}: session.started after ${String(sinceCreateMs)} ms`,
        ids: { call: live.sessionId },
        data: { sinceCreateMs },
      });
      this.#delegation.onVoiceReady();
    });
    live.on("delegation", (event) => {
      void this.#delegation.onDelegation(event);
    });
    live.on("inputTranscript", (event) => {
      this.#delegation.onInputTranscript(event);
    });
    live.on("outputTranscript", (event) => {
      this.#delegation.onOutputTranscript(event);
    });
    live.on("error", (error) => {
      const message =
        error.source === "server"
          ? `${error.event.error.code}: ${error.event.error.message}${error.event.client_event_id === undefined ? "" : ` (answering ${error.event.client_event_id})`}`
          : error.error.message;
      this.#emit({
        level: "error",
        src: "voice",
        kind: "voice.error",
        msg: `voice: ${message}`,
        ids: { call: live.sessionId },
        data:
          error.source === "server"
            ? {
                source: "server",
                code: error.event.error.code,
                message: error.event.error.message,
                clientEventId: error.event.client_event_id ?? null,
              }
            : { source: "client", code: null, message: error.error.message, clientEventId: null },
      });
      this.#broadcast({ kind: "log", level: "error", message: `voice: ${message}` });
    });
    const ended = (why: string) => {
      if (this.#live !== live) return;
      this.#live = null;
      this.#delegation.onVoiceEnded();
      this.#mailbox?.noteCallEnded();
      this.#emit({
        level: "info",
        src: "voice",
        kind: "voice.ended",
        msg: `voice session ended (${why})`,
        ids: { call: live.sessionId },
        data: { reason: why },
      });
      this.#publishStatus();
    };
    live.on("closed", (event) => {
      this.#emit({
        level: "info",
        src: "voice",
        kind: "voice.closed",
        msg: `voice session ${live.sessionId} closed: ${event.reason}`,
        ids: { call: live.sessionId },
        data: { reason: event.reason },
      });
      ended(event.reason);
    });
    live.on("disconnected", () => {
      ended("disconnected");
    });
    const createMs = Date.now() - createStartedAt;
    const user = userName === null ? "unnamed" : "named";
    this.#emit({
      level: "info",
      src: "voice",
      kind: "voice.started",
      msg: `voice session ${live.sessionId} started: created in ${String(createMs)} ms for page ${clientId ?? "(unidentified)"}, user ${user}, bound to ${bound?.label ?? "no session"}`,
      ids: clientId === null ? {} : { surface: clientId },
      data: { createMs, user, boundTo: bound?.label ?? null },
    });
    this.#forgetSetup(setup);
    this.#publishStatus();
    return { sdpAnswer: live.sdpAnswer, sessionId: live.sessionId };
  }

  /** Starts listening on 127.0.0.1 and resolves with the bound port. */
  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = this.#router.createServer();
      this.#http = server;
      server.once("error", reject);
      server.listen(this.#opts.config.port, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : this.#opts.config.port;
        this.#port = port;
        resolve(port);
      });
    });
  }

  /** Raises the browser tab showing this bridge's page, if a browser on this machine has one. */
  focusPage(): Promise<boolean> {
    if (this.#port === null) return Promise.resolve(false);
    return focusPage(`http://127.0.0.1:${String(this.#port)}`, execRunCommand);
  }

  async close(): Promise<void> {
    this.#stopPresence?.();
    this.#stopPresence = null;
    this.#mailbox?.stop();
    if (this.#live !== null) await this.#live.close();
    this.#surfaces.close();
    const http = this.#http;
    if (http !== null) {
      await new Promise<void>((resolve) => {
        http.close(() => {
          resolve();
        });
      });
    }
  }

  /**
   * Hooks fire in every Claude Code session where the plugin is enabled. We only act on the
   * bound one. When the bound session's id is unknown (the `/voice` launch path when the
   * `claude agents` lookup failed) we adopt the first session that reports in from the bound
   * session's working directory: exactly that directory, not one inside it, since other sessions
   * commonly run in worktrees nested in the repository. Hooks from elsewhere are ignored until
   * then. When the bound directory is unknown too, the first session to report in is adopted.
   */
  #isBoundSession(sessionId: string, cwd: string | null): boolean {
    const bound = this.#bound;
    if (bound === null) return false;
    if (bound.sessionId === null) {
      if (bound.cwd !== null && (cwd === null || resolve(cwd) !== resolve(bound.cwd))) return false;
      this.#bound = { ...bound, sessionId };
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "session.adopted",
        msg: `adopted session id ${sessionId} from first hook`,
        ids: { session: sessionId },
        data: {},
      });
      this.#hooksSeen = true;
      this.#publishStatus();
      return true;
    }
    const matches = bound.sessionId === sessionId;
    if (matches && !this.#hooksSeen) {
      this.#hooksSeen = true;
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "session.first-hook",
        msg: `first hook from the bound session ${sessionId}`,
        ids: { session: sessionId },
        data: {},
      });
      this.#publishStatus();
    }
    return matches;
  }

  /**
   * Hands the bound session's plugin its next request, logging the plugin attaching (its first
   * poll after a gap) and each claim with how long the request waited. Polls that find nothing
   * are not logged: the plugin polls every second.
   */
  #claimRequest(sessionId: string): SpokenRequest | null {
    const wasAttached = this.#handoff.isAttached(sessionId);
    const request = this.#handoff.claim(sessionId);
    if (!wasAttached) {
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "request.plugin-attached",
        msg: `the plugin in session ${sessionId} is polling for spoken requests`,
        ids: { session: sessionId },
        data: {},
      });
    }
    if (request !== null) {
      const offeredAt = this.#offeredAt.get(request.id);
      this.#offeredAt.delete(request.id);
      const waitedMs = offeredAt === undefined ? null : Date.now() - offeredAt;
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "request.claimed",
        msg: `claimed by the session's plugin${waitedMs === null ? "" : ` ${String(waitedMs)} ms after it was offered`}`,
        ids: { request: request.id, session: sessionId },
        data: { waitedMs },
      });
    }
    return request;
  }

  /**
   * Posts `text` to the bound session's inbox socket and records what the socket took. Accepted
   * means the socket took the bytes, not that the session acted on them; `ids` names the spoken
   * request the text carries, or is null for a plain message.
   */
  async #postToInbox(bound: BoundSession, text: string, ids: { readonly request: string } | null): Promise<void> {
    const { connectMs, totalMs, replyBytes } = await postToSession(bound, text);
    const bytes = Buffer.byteLength(text);
    this.#emit({
      level: "info",
      src: "inbox",
      kind: "inbox.post.done",
      msg: `${bound.socketPath} accepted ${ids === null ? "message" : "request"} (${String(bytes)} bytes) in ${String(totalMs)} ms, connected in ${String(connectMs)} ms (${String(replyBytes)} reply bytes)`,
      ...(ids === null ? {} : { ids }),
      data: { what: ids === null ? "message" : "request", bytes, connectMs, totalMs, replyBytes },
    });
  }

  /**
   * True only when `sessionId` is the bound session's known id. Unlike {@link #isBoundSession}
   * this never adopts an id: a plugin claiming requests must prove it is the bound session.
   */
  #isBoundSessionStrict(sessionId: string): boolean {
    return this.#bound?.sessionId === sessionId;
  }

  /**
   * Speaks a `say` call when it comes from the bound session. A call naming any other session (or
   * naming one while nothing is bound) is not spoken. A call naming no session (`vox say` run
   * where Claude Code set no session id) is spoken, as is any call while the bound id is still
   * unknown: there is nothing to compare against, and a `say` carries no working directory to
   * adopt an id by, so it never adopts one.
   */
  #say(call: SayCall): SayOutcome {
    const bound = this.#bound;
    const boundId = bound === null ? undefined : bound.sessionId;
    const speaksForBound = call.sessionId === null || boundId === null || boundId === call.sessionId;
    if (!speaksForBound) {
      this.#emit({
        level: "info",
        src: "tool",
        kind: "tool.say.received",
        msg: `say from session ${call.sessionId} ignored: not the bound session`,
        ids: { session: call.sessionId },
        data: { chars: call.text.length, outcome: "not-bound-session" },
      });
      return "not-bound-session";
    }
    const request = this.#delegation.status().activeDelegationId;
    this.#emit({
      level: "info",
      src: "tool",
      kind: "tool.say.received",
      msg: `say received (${String(call.text.length)} chars)`,
      ids: {
        ...(request === null ? {} : { request }),
        ...(call.sessionId === null ? {} : { session: call.sessionId }),
      },
      data: { chars: call.text.length, outcome: "sent" },
    });
    this.#onClaudeEvent(call);
    return "sent";
  }

  #onClaudeEvent(event: ClaudeEvent): void {
    try {
      this.#delegation.onClaudeEvent(event);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.#emit({
        level: "error",
        src: "bridge",
        kind: "router.event-failed",
        msg: `event ${event.kind} failed: ${error}`,
        data: { event: event.kind, error },
      });
    }
  }

  #publishStatus(): void {
    this.#mailbox?.noteStatusChanged();
    this.#publishState();
  }

  /** Publishes the surface contract's state, when it changed. */
  #publishState(): void {
    this.#stateStore.set(this.#deriveState());
  }

  #deriveState(): BridgeState {
    const bound = this.#bound;
    const status = this.#delegation.status();
    return deriveBridgeState({
      agent: AGENT_PLATFORM,
      bound: bound === null ? null : { label: bound.label, cwd: bound.cwd, sessionId: bound.sessionId },
      sessionReachable: bound !== null && this.#sessionReachable,
      activitySeen: this.#hooksSeen,
      callPhase: this.#callPhase(),
      callMedia: this.#callMedia(),
      muted: this.#muted,
      requests: this.#delegation.requestsInFlight(),
      lastEndedRequest: null,
      pendingPermission: status.pendingPermission,
      pendingLink: this.#mailbox?.status().pending ?? null,
      remoteLinksConfigured: this.#mailbox !== null,
    });
  }

  /**
   * Where the call is: `connecting` while any set-up not cancelled is pending (including one that
   * will replace a live call), `ending` while a hang-up waits for the live session to close.
   */
  #callPhase(): CallPhase {
    if (this.#setups.some((setup) => !setup.cancelled)) return "connecting";
    if (this.#live === null) return "idle";
    return this.#closing > 0 ? "ending" : "live";
  }

  /** Whether a call is up to mute: connecting or live. */
  #callIsUp(): boolean {
    const phase = this.#callPhase();
    return phase === "connecting" || phase === "live";
  }

  /**
   * Who holds (or is about to hold) the call: the latest set-up still going, else the live call's
   * owner. Null when nobody does, or the owner did not identify itself.
   */
  #currentOwner(): string | null {
    const pending = this.#setups.filter((setup) => !setup.cancelled).at(-1);
    if (pending !== undefined) return pending.clientId;
    return this.#live === null ? null : this.#callOwner;
  }

  #callMedia(): CallMedia | null {
    if (this.#callPhase() === "idle") return null;
    return this.#currentOwner()?.startsWith(MAILBOX_OWNER_PREFIX) === true ? "phone" : "laptop";
  }

  /** What each surface command does; see the architecture plan's Task 10 handler table. */
  #commandHandlers(): CommandHandlers {
    return {
      "call.start": async (surface, { sdpOffer, user }) => {
        try {
          const { sdpAnswer } = await this.createVoiceSession({ sdpOffer, clientId: surface.id, userName: user ?? null });
          return { sdpAnswer };
        } catch (err) {
          if (err instanceof VoiceUnavailableError) throw new CommandRefusal("unavailable", err.message);
          if (err instanceof CallSetupCancelledError) throw new CommandRefusal("not-allowed-now", err.message);
          throw err;
        }
      },
      // The device holding the mic has already acted on its own mute, so while a call is up the
      // bridge records it and never refuses it; a mute from another surface is the same change,
      // and the mic holder applies it from state.
      "call.setMuted": (_surface, { muted }) => {
        if (this.#callIsUp()) this.#recordMute(muted);
        else muteWithNoCall();
        return Promise.resolve(undefined);
      },
      "call.hangUp": async (surface) => {
        if (this.#callPhase() === "idle") return undefined;
        const owner = this.#currentOwner();
        if (surface.role === "media" && owner !== null && owner !== surface.id) {
          throw new CommandRefusal("not-allowed-now", "Another page holds the call.");
        }
        this.#cancelSetups();
        const live = this.#live;
        if (live !== null) await this.#hangUpLive(live, surface.role === "media" ? "page" : "terminal");
        return undefined;
      },
      "conversation.end": () => {
        this.#delegation.endConversation();
        return Promise.resolve(undefined);
      },
      "remoteLink.mint": async (_surface, { user }) => {
        const mailbox = this.#mailbox;
        if (mailbox === null) throw new CommandRefusal("unavailable", "Remote links are not configured.");
        try {
          const { id, link, expiresAt } = await mailbox.mint(user ?? null);
          return { id, link, expiresAt };
        } catch (err) {
          if (err instanceof MailboxBusyError) throw new CommandRefusal("not-allowed-now", "A phone already holds the call.");
          throw err;
        }
      },
      "page.focus": async () => ({ focused: await this.focusPage() }),
      "session.bind": async (surface, { sessionId }) => {
        this.#authorizeSessionBind(surface);
        let session: BoundSession;
        try {
          session = await (this.#opts.resolveBoundSession ?? defaultResolveBoundSession)(sessionId);
        } catch (err) {
          if (err instanceof SessionResolutionError) throw new CommandRefusal("not-allowed-now", err.message);
          throw err;
        }
        this.bindSession(session, { surfaceId: surface.id });
        return undefined;
      },
    };
  }

  /**
   * The one place the bridge decides whether `surface` may choose the bound session, after the
   * allow list's role check has passed. It accepts every such surface: the bridge cannot tell a
   * person's "bind here" press from a local process claiming the role (see `allow-list.ts`).
   * A stricter rule refuses by throwing a {@link CommandRefusal}, here and nowhere else.
   */
  #authorizeSessionBind(_surface: SurfaceIdentity): void {
    // Accepts every surface the allow list let through.
  }

  /** Sends a surface event to every connected surface. */
  #broadcast(event: SurfaceEventBody): void {
    this.#surfaces.broadcastEvent(event);
  }

  /** The ids every event gets: the bound session's (when known) and the live call's. */
  #scopeIds(): CorrelationIds {
    const session = this.#bound?.sessionId ?? null;
    const call = this.#live?.sessionId ?? null;
    return { ...(session === null ? {} : { session }), ...(call === null ? {} : { call }) };
  }
}

/** Resolves a surface's `session.bind` id with the real `claude agents` lookup; the exact id wins before cwd. */
function defaultResolveBoundSession(sessionId: string): Promise<BoundSession> {
  return resolveSession(sessionId, { cwd: process.cwd() });
}

/** Human label for a session when only its working directory is known. */
export function labelForCwd(cwd: string): string {
  return basename(cwd) || cwd;
}
