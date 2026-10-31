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
import { sendEscape } from "./claude/interrupt.js";
import { boundSessionFromEnv } from "./claude/sessions.js";
import type { ServerConfig } from "./config.js";
import type { BoundSession, ClaudeEvent, ServerStatus, VoiceCommand } from "./core/contracts.js";
import { DelegationRouter } from "./core/delegation-router.js";
import type { BindRequest } from "./http/api.js";
import { VoiceUnavailableError, registerApiRoutes } from "./http/api.js";
import { Router } from "./http/router.js";
import { UiStream } from "./http/ui-stream.js";
import { LiveVoiceSession } from "./openai/live-session.js";
import { buildInstructions } from "./openai/prompt.js";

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

export class VoiceClaudeServer {
  readonly #opts: VoiceClaudeServerOptions;
  readonly #router = new Router();
  readonly #ui = new UiStream();
  readonly #delegation: DelegationRouter;
  #http: HttpServer | null = null;
  #bound: BoundSession | null = null;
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
        this.#ui.broadcast(event);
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
      createVoiceSession: (sdp) => this.createVoiceSession(sdp),
      getStatus: () => this.status(),
      onEvent: (event) => {
        this.#onClaudeEvent(event);
      },
      bind: (request) => this.bind(request),
    });
    this.#router.serveStatic(opts.publicDir);
  }

  /** Current merged status snapshot. */
  status(): ServerStatus {
    const bound = this.#bound;
    return {
      boundSession: bound ? { label: bound.label, cwd: bound.cwd, sessionId: bound.sessionId } : null,
      voiceConnected: this.#live !== null,
      hooksSeen: this.#hooksSeen,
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

  /** Exchanges the browser's SDP offer for a GPT-Live session and wires its events. */
  async createVoiceSession(sdpOffer: string): Promise<{ sdpAnswer: string; sessionId: string }> {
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
      this.#ui.broadcast({ kind: "log", level: "error", message: `voice: ${message}` });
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

  /** Starts listening on 127.0.0.1 and resolves with the bound port. */
  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = this.#router.createServer();
      this.#http = server;
      server.once("error", reject);
      server.listen(this.#opts.config.port, "127.0.0.1", () => {
        const address = server.address();
        resolve(typeof address === "object" && address !== null ? address.port : this.#opts.config.port);
      });
    });
  }

  async close(): Promise<void> {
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
    this.#ui.broadcast({ kind: "status", status: this.status() });
  }

  #log(level: LogLevel, message: string): void {
    this.#opts.log?.(level, message);
  }
}

/** Human label for a session when only its working directory is known. */
export function labelForCwd(cwd: string): string {
  return basename(cwd) || cwd;
}
