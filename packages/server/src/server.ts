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
import { boundSessionFromEnv } from "./claude/sessions.js";
import type { ServerConfig } from "./config.js";
import { DelegationRouter } from "./core/delegation-router.js";
import type { BindRequest, SayCall } from "./http/api.js";
import { VoiceUnavailableError, registerApiRoutes } from "./http/api.js";
import { registerCommandRoutes } from "./http/commands-api.js";
import { SurfaceSocket } from "./http/surface-socket.js";
import { registerRequestRoutes } from "./http/requests-api.js";
import { Router } from "./http/router.js";
import { UiStream } from "./http/ui-stream.js";
import { LiveVoiceSession, type LiveSessionDeps } from "./openai/live-session.js";
import { MailboxBusyError, MailboxService, type LiveCall } from "./mailbox/mailbox.js";
import { newRunId } from "./observability/event-log.js";
import { createS3Store } from "./mailbox/s3-store.js";
import { buildInstructions } from "./openai/prompt.js";
import type {
  BridgeState,
  CallMedia,
  CallPhase,
  SayOutcome,
  ServerStatus,
  SpokenRequest,
  SurfaceEventBody,
  UiEvent,
  VoiceCallRequest,
  VoiceCommand,
} from "@agtvox/contracts";
import type { BoundSession } from "./claude/bound-session.js";
import type { ClaudeEvent } from "./claude/events.js";

export type LogLevel = "info" | "warn" | "error";
export type Logger = (level: LogLevel, message: string) => void;

export interface AgentVoxServerOptions {
  readonly config: ServerConfig;
  /** Directory holding the built companion page (`index.html`, `main.js`, `style.css`). */
  readonly publicDir: string;
  readonly log?: Logger;
  /** Network seams of the GPT-Live session; OpenAI's real API when omitted (tests replace it). */
  readonly liveSessionDeps?: LiveSessionDeps;
  /** How the bound session's presence is checked; the real system calls when omitted. */
  readonly presence?: WatchPresenceOptions;
}

/**
 * Call-owner prefix for calls answered through the mailbox. Such a phone has no event stream to
 * this bridge, so its "page gone" signal never applies.
 */
const MAILBOX_OWNER_PREFIX = "mailbox:";

/**
 * How long the bridge waits after the call's page loses its event stream before hanging up.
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
  readonly #router = new Router({
    log: (level, message) => {
      this.#log(level, `http: ${message}`);
    },
  });
  readonly #ui = new UiStream({
    onClientGone: (clientId) => {
      this.#log("info", `page ${clientId}: event stream closed${this.#callOwner === clientId ? " (it holds the call)" : ""}`);
      this.#pageGone(clientId);
    },
    onClientSeen: (clientId) => {
      this.#log("info", `page ${clientId}: event stream opened`);
      this.#pageBack(clientId);
    },
  });
  /** Port actually bound, known once {@link listen} resolves; the page's address derives from it. */
  #port: number | null = null;
  /** Page (event-stream client id) that owns the live call, when it told us. */
  #callOwner: string | null = null;
  /** Pending hang-up after the owning page's stream vanished; cancelled if it reconnects. */
  #ownerGoneTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #delegation: DelegationRouter;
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
          this.#log(
            "info",
            `delegation ${request.id}: offered to the session's plugin (${String(this.#handoff.pendingCount)} waiting to be claimed)`,
          );
          return;
        }
        await this.#postToInbox(bound, request.text, `delegation ${request.id}`);
        this.#log("info", `delegation ${request.id}: posted to the inbox socket (no plugin polling)`);
      },
      withdrawRequest: (requestId) => {
        const offeredAt = this.#offeredAt.get(requestId);
        this.#offeredAt.delete(requestId);
        if (this.#handoff.withdraw(requestId)) {
          const waited = offeredAt === undefined ? "" : ` after ${String(Date.now() - offeredAt)} ms unclaimed`;
          this.#log("info", `delegation ${requestId}: withdrawn before any claim${waited}`);
        }
      },
      postToClaude: async (text) => {
        const bound = this.#bound;
        if (bound === null) throw new Error("no Claude Code session is bound");
        await this.#postToInbox(bound, text, "message");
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
      log: (level, message) => {
        this.#log(level, `router: ${message}`);
      },
    });

    const mailboxConfig = opts.config.mailbox;
    const mailbox =
      mailboxConfig === null
        ? null
        : new MailboxService({
            store: createS3Store(mailboxConfig),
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
            log: (level, message) => {
              this.#log(level, `mailbox: ${message}`);
            },
          });
    this.#mailbox = mailbox;
    this.#stateStore = new BridgeStateStore(this.#deriveState(), newRunId());
    this.#dispatcher = new CommandDispatcher({
      handlers: this.#commandHandlers(),
      currentRev: () => this.#stateStore.rev,
    });
    this.#surfaces = new SurfaceSocket({
      store: this.#stateStore,
      dispatch: (surface, command, transport) => this.#dispatcher.dispatch(surface, command, transport),
      onSurfaceSeen: (id) => {
        this.#log("info", `page ${id}: surface socket opened`);
        this.#pageBack(id);
      },
      onSurfaceGone: (id) => {
        this.#log("info", `page ${id}: surface socket closed${this.#callOwner === id ? " (it holds the call)" : ""}`);
        this.#pageGone(id);
      },
    });

    this.#ui.register(this.#router);
    this.#surfaces.register(this.#router);
    registerHookRoutes(this.#router, {
      isBoundSession: (sessionId, cwd) => this.#isBoundSession(sessionId, cwd),
      onEvent: (event) => {
        this.#onClaudeEvent(event);
      },
      log: (level, message) => {
        this.#log(level, `hooks: ${message}`);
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
      createVoiceSession: (call) => this.createVoiceSession(call),
      getStatus: () => this.status(),
      say: (call) => this.#say(call),
      bind: (request) => this.bind(request),
      endConversation: () => {
        this.#delegation.endConversation();
      },
      endVoice: (clientId) => this.endVoice(clientId),
      focusPage: () => this.focusPage(),
      setMuted: (muted) => this.setMuted(muted),
      mintMailboxLink: mailbox === null ? null : (userName) => mailbox.mint(userName),
    });
    registerCommandRoutes(this.#router, {
      dispatch: (surface, command, transport) => this.#dispatcher.dispatch(surface, command, transport),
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

  /** Binds an already-resolved session (CLI `--session` path). */
  bindSession(session: BoundSession): void {
    this.#bound = session;
    this.#hooksSeen = false;
    // Requests held for the previous session's plugin must not reach the new one.
    this.#handoff.clear();
    this.#offeredAt.clear();
    this.#delegation.onSessionBound();
    this.#watchPresence(session);
    this.#log(
      "info",
      `bound to ${session.label} (${session.socketPath}, interrupt=${session.interrupt.kind})`,
    );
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
      this.#log(reachable ? "info" : "warn", `session ${session.label} is ${reachable ? "reachable again" : "no longer reachable"}`);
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
   * from the terminal reaches it through the status this publishes (the laptop page's event
   * stream, the phone's mailbox status), and a change pressed on a page is reported here, so the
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
      this.#log("warn", `voice: could not ${muted ? "mute" : "unmute"} at the voice model: ${err instanceof Error ? err.message : String(err)}`);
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
      this.#log("info", "ignoring a hang-up from a page that no longer holds the call");
      return false;
    }
    await this.#hangUpLive(live, clientId === null ? "terminal" : "page");
    return true;
  }

  /** Ends `live` at a person's request, from the terminal (or another surface) or the page holding it. */
  async #hangUpLive(live: LiveVoiceSession, by: "terminal" | "page"): Promise<void> {
    this.#broadcast({ kind: "call", state: "ended-by-terminal" });
    this.#log("info", by === "terminal" ? "voice session ended from the terminal" : "voice session ended by its page");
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
    this.#broadcast({ kind: "call", state: "ended-by-agent" });
    this.#log("info", "voice session ended by the voice agent at the user's request");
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
    this.#broadcast({ kind: "call", state: "moved-to-phone" });
    this.#log("info", "voice session moving to the phone");
    await this.#closeLive(live);
  }

  /**
   * The page owning the call lost its last event stream. A reload or a brief network blip
   * reconnects within moments, so the call is only hung up after a grace period.
   */
  #pageGone(clientId: string): void {
    if (clientId.startsWith(MAILBOX_OWNER_PREFIX)) return;
    if (this.#live === null || this.#callOwner !== clientId) return;
    this.#clearOwnerGoneTimer();
    this.#ownerGoneTimer = setTimeout(() => {
      this.#ownerGoneTimer = null;
      if (this.#live === null || this.#callOwner !== clientId || this.#pagePresent(clientId)) return;
      this.#log("info", "the page holding the call is gone; hanging up");
      void this.endVoice();
    }, PAGE_GONE_GRACE_MS);
    this.#ownerGoneTimer.unref();
  }

  /** Whether the page holds an event stream or a surface socket. */
  #pagePresent(clientId: string): boolean {
    return this.#ui.hasClient(clientId) || this.#surfaces.hasSurface(clientId);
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
      this.#log("info", "closing previous voice session");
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
      this.#log("info", `voice session ${live.sessionId} opened after its call was hung up; closing it`);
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
      this.#log("info", `voice session ${live.sessionId}: session.started after ${String(Date.now() - createStartedAt)} ms`);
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
          ? `${error.event.error.code}: ${error.event.error.message}`
          : error.error.message;
      this.#log("error", `voice: ${message}`);
      this.#broadcast({ kind: "log", level: "error", message: `voice: ${message}` });
    });
    const ended = (why: string) => {
      if (this.#live !== live) return;
      this.#live = null;
      this.#delegation.onVoiceEnded();
      this.#mailbox?.noteCallEnded();
      this.#log("info", `voice session ended (${why})`);
      this.#publishStatus();
    };
    live.on("closed", (event) => {
      ended(event.reason);
    });
    live.on("disconnected", () => {
      ended("disconnected");
    });
    this.#log(
      "info",
      `voice session ${live.sessionId} started: created in ${String(Date.now() - createStartedAt)} ms for page ${clientId ?? "(unidentified)"}, user ${userName === null ? "unnamed" : "named"}, bound to ${bound?.label ?? "no session"}`,
    );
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
    this.#ui.close();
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
      this.#log("info", `adopted session id ${sessionId} from first hook`);
      this.#hooksSeen = true;
      this.#publishStatus();
      return true;
    }
    const matches = bound.sessionId === sessionId;
    if (matches && !this.#hooksSeen) {
      this.#hooksSeen = true;
      this.#log("info", `first hook from the bound session ${sessionId}`);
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
    if (!wasAttached) this.#log("info", `the plugin in session ${sessionId} is polling for spoken requests`);
    if (request !== null) {
      const offeredAt = this.#offeredAt.get(request.id);
      this.#offeredAt.delete(request.id);
      const waited = offeredAt === undefined ? "" : ` ${String(Date.now() - offeredAt)} ms after it was offered`;
      this.#log("info", `delegation ${request.id}: claimed by the session's plugin${waited}`);
    }
    return request;
  }

  /**
   * Posts `text` to the bound session's inbox socket and logs what the socket took. Accepted
   * means the socket took the bytes, not that the session acted on them; `what` names the text
   * for the log (a delegation, or a plain message).
   */
  async #postToInbox(bound: BoundSession, text: string, what: string): Promise<void> {
    const startedAt = Date.now();
    const result = await postToSession(bound, text);
    this.#log(
      "info",
      `inbox: ${bound.socketPath} accepted ${what} (${String(Buffer.byteLength(text))} bytes) in ${String(Date.now() - startedAt)} ms (${String(result.reply.length)} reply bytes)`,
    );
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
      this.#log("info", `say from session ${call.sessionId} ignored: not the bound session`);
      return "not-bound-session";
    }
    this.#onClaudeEvent(call);
    return "sent";
  }

  #onClaudeEvent(event: ClaudeEvent): void {
    try {
      this.#delegation.onClaudeEvent(event);
    } catch (err) {
      this.#log("error", `event ${event.kind} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  #publishStatus(): void {
    this.#broadcast({ kind: "status", status: this.status() });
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
    };
  }

  /** Sends a UI event to the local pages' event streams, and its surface event to the surface socket. */
  #broadcast(event: UiEvent): void {
    this.#ui.broadcast(event);
    const surfaceEvent = toSurfaceEvent(event);
    if (surfaceEvent !== null) this.#surfaces.broadcastEvent(surfaceEvent);
  }

  #log(level: LogLevel, message: string): void {
    this.#opts.log?.(level, message);
  }
}

/**
 * The surface contract's event for a page event, or null when it has none: status is state, not
 * an event, and the stream's heartbeat is the event stream's own framing.
 */
function toSurfaceEvent(event: UiEvent): SurfaceEventBody | null {
  switch (event.kind) {
    case "caption":
      return { kind: "caption", role: event.role, text: event.text, final: event.final };
    case "log":
      return { kind: "log", level: event.level, message: event.message };
    case "call":
      return { kind: "call.ended", by: CALL_ENDED_BY[event.state] };
    default:
      return null;
  }
}

/** Who ended a call, by the page event's wording. */
const CALL_ENDED_BY = {
  "ended-by-terminal": "terminal",
  "ended-by-agent": "agent",
  "moved-to-phone": "moved-to-phone",
} as const;

/** Human label for a session when only its working directory is known. */
export function labelForCwd(cwd: string): string {
  return basename(cwd) || cwd;
}
