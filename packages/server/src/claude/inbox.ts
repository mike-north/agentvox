/**
 * Posting a user message into a running interactive Claude Code session through its inbox
 * Unix socket. Messages arrive between tool calls mid-turn, or start a new turn when idle.
 * Connection and payload write acceptance are bounded independently so an unresponsive inbox
 * cannot retain a caller's socket and message indefinitely.
 *
 * The transport is documented; the message line format is not (see {@link encodeInboxUserMessage}),
 * so the wire format is isolated in that single function.
 *
 * @see https://code.claude.com/docs/en/cross-session-messaging (section "The session's inbox socket")
 */
import { connect } from "node:net";
import type { BoundSession } from "./bound-session.js";

/** Default budget for connecting to the socket or having it accept a write. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 5000;

/** How long to keep listening for a response after the message is written. */
export const DEFAULT_REPLY_WINDOW_MS = 1000;

/** Options for {@link postToSession}. */
export interface PostOptions {
  /** Maximum time to wait for either the connection or payload write to complete. */
  readonly timeoutMs?: number;
  /** Maximum time to collect response bytes after writing; the peer closing ends it sooner. */
  readonly replyWindowMs?: number;
  /** A caller can withdraw authority before any bytes are written to a connected inbox. */
  readonly canWrite?: () => boolean;
  /** Ends an in-flight connection and its deadlines when the owning adapter closes. */
  readonly signal?: AbortSignal;
}

/** Outcome of a post: whatever the session wrote back (usually nothing), and how long it took. */
export interface PostResult {
  /** Raw response text from the socket; empty when the session said nothing. */
  readonly reply: string;
  /** Size of {@link reply} in UTF-8 bytes. */
  readonly replyBytes: number;
  /** Whole milliseconds from starting the post until the socket accepted the connection. */
  readonly connectMs: number;
  /**
   * Whole milliseconds from starting the post until it finished: the connect, the write and the
   * reply window (cut short when the session closes the socket). Never less than `connectMs`.
   */
  readonly totalMs: number;
}

/**
 * Encodes the optional first line that authenticates to the inbox socket.
 * Documented format: `{"type":"auth","token":"<token>"}`.
 */
export function encodeInboxAuth(token: string): string {
  return `${JSON.stringify({ type: "auth", token })}\n`;
}

/**
 * Encodes one user message as a single newline-terminated JSON line.
 *
 * UNDOCUMENTED FORMAT: the cross-session-messaging docs do not specify the message line. The
 * shape below is the one reported to work in anthropics/claude-code#103048 and #103123. If Claude
 * Code changes or documents a different shape, this is the only function to change.
 *
 * @see https://github.com/anthropics/claude-code/issues/103048
 * @see https://github.com/anthropics/claude-code/issues/103123
 */
export function encodeInboxUserMessage(text: string): string {
  return `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;
}

/**
 * Connects to the session's inbox socket, sends the (optional) auth line and `text` as a user
 * message, then collects any response for a short window before closing.
 * Rejects with an error naming the socket path if the connection or write fails or times out.
 * Owner cancellation rejects and releases the connection and timers; it cannot recall sent bytes.
 */
export function postToSession(
  session: Pick<BoundSession, "socketPath" | "token">,
  text: string,
  opts: PostOptions = {},
): Promise<PostResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const replyWindowMs = opts.replyWindowMs ?? DEFAULT_REPLY_WINDOW_MS;
  const { socketPath, token } = session;

  return new Promise<PostResult>((resolve, reject) => {
    opts.signal?.throwIfAborted();
    const startedAt = performance.now();
    let connectMs = 0;
    const socket = connect(socketPath);
    const chunks: Buffer[] = [];
    let settled = false;
    let writeComplete = false;
    let connectTimer: NodeJS.Timeout | undefined = setTimeout(() => {
      fail(new Error(`Timed out after ${String(timeoutMs)} ms connecting to Claude Code inbox socket ${socketPath}`));
    }, timeoutMs);
    let writeTimer: NodeJS.Timeout | undefined;
    let replyTimer: NodeJS.Timeout | undefined;

    function cleanup(): void {
      opts.signal?.removeEventListener("abort", abort);
      clearTimeout(connectTimer);
      clearTimeout(writeTimer);
      clearTimeout(replyTimer);
      connectTimer = undefined;
      writeTimer = undefined;
      replyTimer = undefined;
    }

    function fail(error: Error): void {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    }

    function finish(): void {
      if (settled) return;
      settled = true;
      cleanup();
      const replyBuffer = Buffer.concat(chunks);
      const totalMs = Math.max(Math.round(performance.now() - startedAt), connectMs);
      socket.end();
      socket.destroy();
      resolve({ reply: replyBuffer.toString("utf8"), replyBytes: replyBuffer.length, connectMs, totalMs });
    }

    /** Cancellation ends transport observation; bytes already accepted cannot be recalled. */
    function abort(): void {
      const reason: unknown = opts.signal?.reason;
      fail(reason instanceof Error ? reason : new Error("The inbox post was cancelled."));
    }

    opts.signal?.addEventListener("abort", abort, { once: true });

    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    // The peer can end its reply side while our write is still backpressured.
    socket.on("end", () => {
      if (writeComplete) finish();
    });
    socket.on("close", () => {
      if (writeComplete) finish();
      else fail(new Error(`Inbox socket ${socketPath} closed before accepting the message`));
    });
    socket.on("error", (error: Error) => {
      fail(new Error(`Could not post to Claude Code inbox socket ${socketPath}: ${error.message}`, { cause: error }));
    });
    socket.on("connect", () => {
      if (settled) return;
      if (opts.canWrite?.() === false) {
        fail(new Error("This session is no longer using that inbox."));
        return;
      }
      connectMs = Math.round(performance.now() - startedAt);
      clearTimeout(connectTimer);
      connectTimer = undefined;
      const payload = (token === null ? "" : encodeInboxAuth(token)) + encodeInboxUserMessage(text);
      writeTimer = setTimeout(() => {
        fail(new Error(`Timed out after ${String(timeoutMs)} ms writing to inbox socket ${socketPath}`));
      }, timeoutMs);
      socket.write(payload, (error) => {
        if (error || settled) return; // errors surface through the "error" event; cancellation must not rearm a timer
        writeComplete = true;
        clearTimeout(writeTimer);
        writeTimer = undefined;
        if (socket.readableEnded) finish();
        else replyTimer = setTimeout(finish, replyWindowMs);
      });
    });
  });
}
