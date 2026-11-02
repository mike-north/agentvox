/**
 * Shared contracts between the three halves of voice-claude:
 *
 *  - the Claude Code side (hook receiver + `say`/`present` MCP tools) produces {@link ClaudeEvent}s,
 *  - the OpenAI GPT-Live side produces typed server events (see `openai/live`),
 *  - the delegation router consumes both and emits {@link VoiceCommand}s toward GPT-Live and
 *    {@link UiEvent}s toward the browser companion.
 *
 * Everything here is transport-agnostic data. Nothing in this module touches sockets or HTTP.
 */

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

/** What Claude asked to show on the whiteboard via the `present` tool. */
export interface Whiteboard {
  readonly title: string;
  /** Spoken-size summary (≤ 2 sentences) fed to the voice model so it can discuss the board. */
  readonly summary: string;
  readonly markdown: string | null;
  readonly mermaid: string | null;
  /** Wall-clock time the board was set, ISO 8601. */
  readonly updatedAt: string;
}

/**
 * Events originating from the bound Claude Code session, normalized from hook payloads and
 * MCP tool calls. `sessionId` is null when the source could not identify its session.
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
  | {
      readonly kind: "present";
      readonly sessionId: string | null;
      readonly board: Whiteboard;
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
  | { readonly kind: "whiteboard"; readonly board: Whiteboard | null }
  | { readonly kind: "log"; readonly level: "info" | "warn" | "error"; readonly message: string }
  /**
   * Liveness beat sent to each subscriber every `everyMs` while the stream is otherwise idle,
   * so the page can tell a healthy quiet stream from a dead one. `at` is wall-clock ms.
   */
  | { readonly kind: "heartbeat"; readonly at: number; readonly everyMs: number }
  /**
   * The call was ended from the terminal side (the status bar's Disconnect). The page drops
   * its media and shows itself as finished; the tab has nothing further to do.
   */
  | { readonly kind: "call"; readonly state: "ended-by-terminal" };

/** Snapshot of server state for the companion page and `/api/state`. */
export interface ServerStatus {
  readonly boundSession: Pick<BoundSession, "label" | "cwd" | "sessionId"> | null;
  readonly voiceConnected: boolean;
  /** Whether the microphone is muted at the bridge's request (the terminal's Mute button). */
  readonly voiceMuted: boolean;
  readonly activeDelegationId: string | null;
  readonly pendingPermission: { readonly requestId: string; readonly toolName: string; readonly description: string } | null;
  readonly hooksSeen: boolean;
  /** Hosted-relay link, when the bridge was started with `--relay`; null otherwise. */
  readonly relay: RelayStatus | null;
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

/** What the local page shows so the user can open the companion page elsewhere. */
export interface RelayStatus {
  /** Session code to type on the remote page, in display form (`ABCD-EFGH`). */
  readonly code: string;
  /** Remote page URL with the code pre-filled; null while the relay is unreachable. */
  readonly pageUrl: string | null;
  readonly connected: boolean;
}

/**
 * The prompt envelope posted into Claude Code for a delegated spoken request. Kept as a pure
 * function so the exact wording is unit-testable and the etiquette skill can quote it.
 */
export function renderDelegationEnvelope(delegationId: string, transcript: string): string {
  return [
    `[voice-claude · delegation ${delegationId}] Spoken request from Mike:`,
    `"${transcript.trim()}"`,
    "Reply for voice with the `say` tool (≤2 sentences); anything long or visual goes in the terminal.",
  ].join("\n");
}
