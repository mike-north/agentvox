/**
 * `VoiceClaudeServer` assembles the whole bridge into one process: the HTTP surface (companion
 * page, hook endpoints, MCP tool proxy, `/api/*`), the bound Claude Code session, the live
 * GPT-Live session, and the {@link DelegationRouter} that connects them.
 *
 * Responsibilities and boundaries:
 *  - Owns connection state (which Claude session is bound, whether voice is up) and publishes a
 *    merged {@link ServerStatus} to the browser.
 *  - Delegates every cross-party decision to the router; this module only wires events.
 *  - Binds one Claude session at a time; a later `bind` replaces the earlier one.
 */
import type { Server as HttpServer } from "node:http";
import { basename } from "node:path";
import { registerHookRoutes } from "./claude/hooks-receiver.js";
import { postToSession } from "./claude/inbox.js";
import { execRunCommand } from "./claude/run-command.js";
import { focusPage } from "./host/browser-tabs.js";
import { sendEscape } from "./claude/interrupt.js";
import { boundSessionFromEnv } from "./claude/sessions.js";
import type { ServerConfig } from "./config.js";
import type { BoundSession, ClaudeEvent, RelayStatus, ServerStatus, UiEvent, VoiceCommand } from "./core/contracts.js";
import { DelegationRouter } from "./core/delegation-router.js";
import type { BindRequest } from "./http/api.js";
import { VoiceUnavailableError, handleRelayRequest, registerApiRoutes } from "./http/api.js";
import { Router } from "./http/router.js";
import { UiStream } from "./http/ui-stream.js";
import { LiveVoiceSession } from "./openai/live-session.js";
import { buildInstructions } from "./openai/prompt.js";
import { RelayClient } from "./relay/client.js";
import { formatSessionCode } from "@voice-claude/relay";

export type LogLevel = "info" | "warn" | "error";
export type Logger = (level: LogLevel, message: string) => void;

export interface VoiceClaudeServerOptions {
  readonly config: ServerConfig;
  /** Directory holding the built companion page (`index.html`, `main.js`, `style.css`). */
  readonly publicDir: string;
  /** How the voice agent addresses the user. */
  readonly userName: string;
  readonly log?: Logger;
}

/**
 * How long the bridge waits after the call's page loses its event stream before hanging up.
 * Long enough for a reload or a brief network blip to reconnect, short enough that a closed tab
 * does not leave the microphone open.
 */
const PAGE_GONE_GRACE_MS = 5000;

export class VoiceClaudeServer {
  readonly #opts: VoiceClaudeServerOptions;
  readonly #router = new Router();
  readonly #ui = new UiStream({
    onClientGone: (clientId) => {
      this.#pageGone(clientId);
    },
    onClientSeen: (clientId) => {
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
  /** Present only when started with a relay URL; mirrors every UI event to remote pages. */
  readonly #relay: RelayClient | null;
  #http: HttpServer | null = null;
  #bound: BoundSession | null = null;
  /** Whether the terminal asked for the microphone to be muted; reset per call. */
  #muted = false;
  #live: LiveVoiceSession | null = null;
  #hooksSeen = false;

  constructor(opts: VoiceClaudeServerOptions) {
    this.#opts = opts;
    this.#delegation = new DelegationRouter({
      postToClaude: async (text) => {
        const bound = this.#bound;
        if (bound === null) throw new Error("no Claude Code session is bound");
        await postToSession(bound, text);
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

    this.#ui.register(this.#router);
    registerHookRoutes(this.#router, {
      isBoundSession: (sessionId) => this.#isBoundSession(sessionId),
      onEvent: (event) => {
        this.#onClaudeEvent(event);
      },
    });
    registerApiRoutes(this.#router, {
      createVoiceSession: (sdp, clientId) => this.createVoiceSession(sdp, clientId),
      getStatus: () => this.status(),
      onEvent: (event) => {
        this.#onClaudeEvent(event);
      },
      bind: (request) => this.bind(request),
      endConversation: () => {
        this.#delegation.endConversation();
      },
      endVoice: (clientId) => this.endVoice(clientId),
      focusPage: () => this.focusPage(),
      setMuted: (muted) => this.setMuted(muted),
    });
    this.#router.serveStatic(opts.publicDir);
    const relayUrl = opts.config.relayUrl;
    this.#relay =
      relayUrl === null
        ? null
        : new RelayClient({
            url: relayUrl,
            handle: (request) =>
              handleRelayRequest(
                {
                  createVoiceSession: (sdp, clientId) => this.createVoiceSession(sdp, clientId),
                  getStatus: () => this.status(),
                  endConversation: () => {
                    this.#delegation.endConversation();
                  },
                  endVoice: (clientId) => this.endVoice(clientId),
                },
                request,
              ),
            onInfoChanged: () => {
              this.#publishStatus();
            },
            log: (level, message) => {
              this.#log(level, message);
            },
          });
  }

  /** The relay link, when configured. The CLI prints its code. */
  get relay(): RelayClient | null {
    return this.#relay;
  }

  /** Current merged status snapshot. */
  status(): ServerStatus {
    const bound = this.#bound;
    return {
      boundSession: bound ? { label: bound.label, cwd: bound.cwd, sessionId: bound.sessionId } : null,
      voiceConnected: this.#live !== null,
      voiceMuted: this.#live !== null && this.#muted,
      hooksSeen: this.#hooksSeen,
      relay: this.#relayStatus(),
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
    this.#log(
      "info",
      `bound to ${session.label} (${session.socketPath}, interrupt=${session.interrupt.kind})`,
    );
    this.#publishStatus();
  }

  get boundSession(): BoundSession | null {
    return this.#bound;
  }

  /**
   * Mutes or unmutes the microphone on behalf of the terminal. Resolves false when no call is
   * up. The page's own Mute button talks to OpenAI directly and is not reflected here.
   */
  setMuted(muted: boolean): boolean {
    const live = this.#live;
    if (live === null) return false;
    if (muted) live.mute();
    else live.unmute();
    this.#muted = muted;
    this.#publishStatus();
    return true;
  }

  /**
   * Hangs up the live call on behalf of the terminal: the page is told first so it can show
   * itself as finished, then the GPT-Live session is closed. Resolves false when no call was up.
   */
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
    this.#broadcast({ kind: "call", state: "ended-by-terminal" });
    this.#log("info", clientId === null ? "voice session ended from the terminal" : "voice session ended by its page");
    await live.close();
    return true;
  }

  /** Exchanges the browser's SDP offer for a GPT-Live session and wires its events. */
  /**
   * The page owning the call lost its last event stream. A reload or a brief network blip
   * reconnects within moments, so the call is only hung up after a grace period.
   */
  #pageGone(clientId: string): void {
    if (this.#live === null || this.#callOwner !== clientId) return;
    this.#clearOwnerGoneTimer();
    this.#ownerGoneTimer = setTimeout(() => {
      this.#ownerGoneTimer = null;
      if (this.#live === null || this.#callOwner !== clientId || this.#ui.hasClient(clientId)) return;
      this.#log("info", "the page holding the call is gone; hanging up");
      void this.endVoice();
    }, PAGE_GONE_GRACE_MS);
    this.#ownerGoneTimer.unref();
  }

  #pageBack(clientId: string): void {
    if (this.#callOwner === clientId) this.#clearOwnerGoneTimer();
  }

  #clearOwnerGoneTimer(): void {
    if (this.#ownerGoneTimer !== null) clearTimeout(this.#ownerGoneTimer);
    this.#ownerGoneTimer = null;
  }

  async createVoiceSession(sdpOffer: string, clientId: string | null = null): Promise<{ sdpAnswer: string; sessionId: string }> {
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
    const live = await LiveVoiceSession.create({
      apiKey,
      projectId: this.#opts.config.openaiProjectId,
      model: this.#opts.config.liveModel,
      voice: this.#opts.config.voice,
      instructions: buildInstructions({
        userName: this.#opts.userName,
        sessionLabel: bound?.label ?? "Claude Code",
        cwd: bound?.cwd ?? null,
      }),
      sdpOffer,
    });
    this.#live = live;
    this.#muted = false;
    this.#callOwner = clientId;
    this.#clearOwnerGoneTimer();
    // The session's 0 ms is (close enough to) now: the SDP exchange just completed.
    this.#delegation.onVoiceStarted(Date.now());
    live.on("started", () => {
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
      this.#log("info", `voice session ended (${why})`);
      this.#publishStatus();
    };
    live.on("closed", (event) => {
      ended(event.reason);
    });
    live.on("disconnected", () => {
      ended("disconnected");
    });
    this.#log("info", `voice session ${live.sessionId} started`);
    this.#publishStatus();
    return { sdpAnswer: live.sdpAnswer, sessionId: live.sessionId };
  }

  /**
   * Starts listening on 127.0.0.1 and resolves with the bound port. When a relay is configured
   * the outbound link is started too; it keeps retrying on its own, so a relay that is down at
   * start only logs a warning instead of failing the local bridge.
   */
  listen(): Promise<number> {
    if (this.#relay !== null) {
      this.#relay.start().catch((err: unknown) => {
        this.#log("warn", `relay: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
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
    this.#relay?.stop();
    if (this.#live !== null) await this.#live.close();
    this.#ui.close();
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
   * Hooks fire for every Claude Code session once the plugin is installed. We only act on the
   * bound one. When the bound session's id is unknown (the `/voice` launch path when the
   * `claude agents` lookup failed) we adopt the first session that reports in.
   */
  #isBoundSession(sessionId: string): boolean {
    const bound = this.#bound;
    if (bound === null) return false;
    if (bound.sessionId === null) {
      this.#bound = { ...bound, sessionId };
      this.#log("info", `adopted session id ${sessionId} from first hook`);
      this.#hooksSeen = true;
      this.#publishStatus();
      return true;
    }
    const matches = bound.sessionId === sessionId;
    if (matches && !this.#hooksSeen) {
      this.#hooksSeen = true;
      this.#publishStatus();
    }
    return matches;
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
  }

  /** Sends a UI event to local pages and, through the relay, to remote ones. */
  #broadcast(event: UiEvent): void {
    this.#ui.broadcast(event);
    if (this.#relay === null) return;
    const retain = event.kind === "status" || event.kind === "whiteboard" ? event.kind : undefined;
    this.#relay.publish(event, retain);
  }

  #relayStatus(): RelayStatus | null {
    if (this.#relay === null) return null;
    const info = this.#relay.info();
    return { code: formatSessionCode(info.code), pageUrl: info.pageUrl, connected: info.connected };
  }

  #log(level: LogLevel, message: string): void {
    this.#opts.log?.(level, message);
  }
}

/** Human label for a session when only its working directory is known. */
export function labelForCwd(cwd: string): string {
  return basename(cwd) || cwd;
}
