/**
 * Shared contracts between the three halves of Agent Vox:
 *
 *  - the Claude Code side (hook receiver + the `say` tool) produces {@link ClaudeEvent}s,
 *  - the OpenAI GPT-Live side produces typed server events (see `openai/live`),
 *  - the delegation router consumes both and emits {@link VoiceCommand}s toward GPT-Live and
 *    {@link UiEvent}s toward the browser companion.
 *
 * Everything here is transport-agnostic data. Nothing in this module touches sockets or HTTP.
 */

import { addressee } from "./user-name.js";

/**
 * A page asking the bridge to start a voice call: the WebRTC offer and who is calling. Shared by
 * the local page's `POST /api/session` and the phone's sealed mailbox offer, which both end in
 * the same call set-up.
 */
export interface VoiceCallRequest {
  /** The page's SDP offer, byte-for-byte (its final CRLF is significant). */
  readonly sdpOffer: string;
  /** Identity of the page making the call, so the bridge can tell which page owns it. */
  readonly clientId: string | null;
  /** What the voice agent and Claude call the user on this call; null when the page gave no name. */
  readonly userName: string | null;
}

/** Identity of the Claude Code session the server is bound to. */
export interface BoundSession {
  /** Claude Code session UUID as reported by hooks (`session_id`) and `claude agents --json`. */
  readonly sessionId: string | null;
  /** Absolute path of the session's inbox Unix socket (`/tmp/cc-socks/<pid>.sock`). */
  readonly socketPath: string;
  /** Per-session messaging token, when launched from inside the session. Optional on macOS. */
  readonly token: string | null;
  /** Human-readable name for status display (session name or cwd basename). */
  readonly label: string;
  /** Working directory of the session, when known. */
  readonly cwd: string | null;
  /** How we can interrupt the session, if at all. */
  readonly interrupt: InterruptCapability;
}

/**
 * How the server can send a keystroke (Escape) to the bound session's terminal.
 * `none` means a voice "stop" can only queue a message.
 */
export type InterruptCapability =
  | { readonly kind: "none" }
  | { readonly kind: "tmux"; readonly paneId: string }
  | { readonly kind: "agterm"; readonly sessionId: string };

/** A decision the server returns to a pending `PermissionRequest` hook. */
export type PermissionDecision =
  | { readonly behavior: "allow" }
  | { readonly behavior: "deny"; readonly message: string }
  /** No decision: Claude Code falls through to its normal terminal prompt. */
  | { readonly behavior: "passthrough" };

/**
 * A spoken request on its way into the bound Claude Code session: the delegation id the voice
 * model gave it (the id in the envelope's tag) and the envelope text Claude reads. The id is how
 * the session's plugin claims and acknowledges the request, and how a hook that sees the
 * envelope enter the session is matched back to the delegation waiting for that confirmation.
 */
export interface SpokenRequest {
  readonly id: string;
  readonly text: string;
}

/**
 * Events originating from the bound Claude Code session, normalized from hook payloads, MCP tool
 * calls and the session's own plugin. `sessionId` is null when the source could not identify its
 * session.
 */
export type ClaudeEvent =
  | {
      readonly kind: "stop";
      readonly sessionId: string;
      /** Final assistant text of the turn (may be long; never spoken verbatim). */
      readonly lastAssistantMessage: string;
      readonly stopHookActive: boolean;
    }
  | {
      readonly kind: "tool_used";
      readonly sessionId: string;
      readonly toolName: string;
      /** One-line human summary, e.g. "edited src/foo.ts" or "ran `pnpm test`". */
      readonly summary: string;
    }
  | {
      readonly kind: "permission_request";
      readonly sessionId: string;
      /** Server-generated id used to correlate the voice verdict. */
      readonly requestId: string;
      readonly toolName: string;
      /** Human-readable description of the call (never the raw command alone). */
      readonly description: string;
      /** Resolves the held hook response. Safe to call once; later calls are ignored. */
      readonly resolve: (decision: PermissionDecision) => void;
    }
  /**
   * Claude Code stopped waiting for the bridge's verdict on a `permission_request`: it closed the
   * held hook request before the bridge answered, because the user answered the terminal dialog
   * first, the hook timed out, or the session ended. The request no longer awaits a spoken answer.
   */
  | {
      readonly kind: "permission_withdrawn";
      readonly sessionId: string;
      /** The `requestId` of the `permission_request` that was withdrawn. */
      readonly requestId: string;
    }
  | {
      readonly kind: "notification";
      readonly sessionId: string;
      readonly notificationType: string;
      readonly message: string;
    }
  | {
      readonly kind: "say";
      readonly sessionId: string | null;
      /** Short text Claude wants spoken (≤ 2 sentences enforced upstream). */
      readonly text: string;
    }
  /**
   * A prompt entered the session (its UserPromptSubmit hook): a turn starts, or a message joins
   * the running one. `requestId` is the spoken request's delegation id when the prompt carries
   * an envelope tag, which confirms that request was taken up; null for any other prompt.
   */
  | {
      readonly kind: "prompt_submitted";
      readonly sessionId: string;
      readonly requestId: string | null;
    }
  /**
   * A spoken request entered the session as a user turn, as the session's plugin reports after
   * submitting it. Confirms the delegation was taken up.
   */
  | {
      readonly kind: "request_received";
      readonly sessionId: string;
      /** The delegation id from the envelope's tag. */
      readonly requestId: string;
    }
  /**
   * The session's plugin claimed a spoken request but could not submit it as a turn (the engine
   * refused the prompt). The request will not run; the voice model should say so.
   */
  | {
      readonly kind: "request_dropped";
      readonly sessionId: string;
      readonly requestId: string;
      /** The engine's or plugin's reason, for the log and the spoken explanation. */
      readonly reason: string;
    };

/** Commands the router issues to the GPT-Live session (over the sideband connection). */
export type VoiceCommand =
  | { readonly kind: "thinking"; readonly content: string; readonly delegationId: string | null }
  | { readonly kind: "commentary"; readonly content: string; readonly delegationId: string | null }
  | { readonly kind: "instructions"; readonly content: string; readonly delegationId: string | null };

/** State pushed to the browser companion over its event stream. */
export type UiEvent =
  | { readonly kind: "status"; readonly status: ServerStatus }
  | { readonly kind: "caption"; readonly role: "user" | "assistant"; readonly text: string; readonly final: boolean }
  | { readonly kind: "log"; readonly level: "info" | "warn" | "error"; readonly message: string }
  /**
   * Liveness beat sent to each subscriber every `everyMs` while the stream is otherwise idle,
   * so the page can tell a healthy quiet stream from a dead one. `at` is wall-clock ms.
   */
  | { readonly kind: "heartbeat"; readonly at: number; readonly everyMs: number }
  /**
   * The page's call was ended by the bridge: from the terminal side (the status bar's
   * Disconnect), by the voice agent because the user asked it to hang up, or because a phone
   * opened a remote link and the call moved to it. The page drops its media and shows itself as
   * finished; the tab has nothing further to do.
   */
  | {
      readonly kind: "call";
      readonly state: "ended-by-terminal" | "ended-by-agent" | "moved-to-phone";
    };

/** Snapshot of server state for the companion page and `/api/state`. */
export interface ServerStatus {
  readonly boundSession: Pick<BoundSession, "label" | "cwd" | "sessionId"> | null;
  /**
   * Whether the bound session is still there to talk to: its Claude Code process runs and its
   * inbox socket exists, rechecked every few seconds. False when no session is bound.
   */
  readonly sessionReachable: boolean;
  readonly voiceConnected: boolean;
  /** Whether the microphone is muted at the bridge's request (the terminal's Mute button). */
  readonly voiceMuted: boolean;
  readonly activeDelegationId: string | null;
  readonly pendingPermission: { readonly requestId: string; readonly toolName: string; readonly description: string } | null;
  readonly hooksSeen: boolean;
  /** Remote-link mailbox state, when remote links are configured; null otherwise. */
  readonly mailbox: MailboxStatus | null;
}

/**
 * State of the S3 mailbox that lets a phone join a call without reaching the laptop directly.
 * `pending` is the one disposable link currently waiting for a phone's offer (null when none was
 * minted, it expired, or it was consumed); `remoteLive` is true while a call answered through the
 * mailbox is in progress.
 */
export interface MailboxStatus {
  readonly pending: { readonly id: string; readonly link: string; readonly expiresAt: string } | null;
  readonly remoteLive: boolean;
}

/**
 * The prompt envelope posted into Claude Code for a delegated spoken request. The tag reads as
 * the user's own request relayed by Agent Vox (`[agentvox · request <id>]`), not as one agent
 * delegating to another; the id is the GPT-Live delegation id. The request is attributed to the
 * call's user by name when the call carries one (`Spoken request from Ada:`), otherwise to "the
 * user". Kept as a pure function so the exact wording is unit-testable; the plugin's status band
 * and etiquette skill match this tag and the `Spoken request from <name>:` line.
 */
export function renderDelegationEnvelope(delegationId: string, transcript: string, userName: string | null): string {
  return [
    `[agentvox · request ${delegationId}] Spoken request from ${addressee(userName).name}:`,
    `"${transcript.trim()}"`,
    "Reply for voice with the `say` tool, or the `vox say` shell command if the tool is missing (≤2 sentences); anything long or visual goes in the terminal.",
  ].join("\n");
}

/**
 * The envelope's tag as it opens a line: a prompt that carries it anywhere (at its start, or
 * wrapped in another session's relay preamble) is a spoken request entering the session.
 */
const DELEGATION_TAG_RE = /^\[agentvox · request (?<id>[^\]\s]+)\]/m;

/**
 * The delegation id a prompt's envelope tag names, or null when the prompt is not (or does not
 * carry) a spoken request. The inverse of {@link renderDelegationEnvelope}'s tag, used to match
 * a prompt the session reports entering back to the delegation waiting to hear it was taken up.
 */
export function delegationIdOfPrompt(prompt: string): string | null {
  return DELEGATION_TAG_RE.exec(prompt)?.groups?.["id"] ?? null;
}
