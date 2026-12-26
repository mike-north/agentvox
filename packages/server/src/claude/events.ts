/**
 * Claude Code's own events as the bridge first hears them, normalized from hook payloads and the
 * session's own plugin: the input of the Claude Code adapter (`adapter.ts`),
 * which translates them into the agent contract's data-only `AgentEvent`s.
 *
 * Not a contract: a `permission_request` carries `resolve`, a live callback that releases the
 * held hook response, so these events never leave `claude/`. The adapter keeps that callback by
 * permission id and answers the hold through `answerPermission`.
 */
import type { PermissionDecision } from "@agtvox/contracts";

/**
 * Events originating from the bound Claude Code session, normalized from hook payloads and the
 * session's own plugin. A `say` tool call is not one of them: it is a `SayCall` (`http/api.ts`), which only
 * the bridge's token-checking path accepts.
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
      /** Which call this was, comparable with a `permission_request`'s (see `toolCallKey`). */
      readonly callKey: string;
      /**
       * Whether a subagent or in-process teammate ran the call (the hook payload carries its
       * non-empty `agent_id`), not the session's own turn.
       */
      readonly bySubagent: boolean;
    }
  | {
      readonly kind: "permission_request";
      readonly sessionId: string;
      /** Server-generated id used to correlate the voice verdict. */
      readonly requestId: string;
      readonly toolName: string;
      /** Human-readable description of the call (never the raw command alone). */
      readonly description: string;
      /**
       * Which call the permission is for: equal to the `callKey` of the `tool_used` that reports
       * the same call once it ran (see `toolCallKey`).
       */
      readonly callKey: string;
      /** Resolves the held hook response. Safe to call once; later calls are ignored. */
      readonly resolve: (decision: PermissionDecision) => void;
    }
  /**
   * A held `permission_request` no longer awaits a spoken answer: the receiver's deadline returned
   * no decision, or the hook client closed because it timed out or the session ended.
   * Answering the terminal dialog does not close the hook; the adapter learns of that from the
   * call running.
   */
  | {
      readonly kind: "permission_withdrawn";
      readonly sessionId: string;
      /** The `requestId` of the `permission_request` that was withdrawn. */
      readonly requestId: string;
      /** The receiver returned control to the terminal rather than losing the hook connection. */
      readonly terminalPrompt?: true;
    }
  | {
      readonly kind: "notification";
      readonly sessionId: string;
      readonly notificationType: string;
      readonly message: string;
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
      /** A bounded excerpt of a typed prompt, excluding bridge-generated conversation rows. */
      readonly userPrompt?: string;
      /** The user ran a slash command, other than one that places a call, instead of typing work. */
      readonly userCommand?: true;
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
