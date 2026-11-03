/**
 * The Claude Code session the bridge is bound to, as the Claude Code adapter knows it: where its
 * inbox socket is, the messaging token it exported, and how its terminal can be interrupted.
 *
 * Adapter internals, not a contract: the socket path and token never leave the laptop, and only
 * the label, cwd and session id are published, as the bridge state's `session` in
 * `@agtvox/contracts`.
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
