/**
 * Feeding a spawned program's standard input without letting a closed pipe crash the test process.
 *
 * A program that exits before reading its input (curl met a refused connection, a stub that never
 * reads) closes the read end of the pipe; the parent's write then fails with EPIPE (or
 * ECONNRESET), emitted as an `error` on `child.stdin`. With no listener that event is an uncaught
 * exception that aborts the whole run. That one outcome is expected and harmless once the child
 * has gone; every other stdin error is a real failure and is surfaced.
 */
import type { ChildProcessWithoutNullStreams } from "node:child_process";

/** Stdin errors that only mean "the child stopped reading". */
const CLOSED_PIPE_CODES: ReadonlySet<string | undefined> = new Set(["EPIPE", "ECONNRESET"]);

/**
 * Writes `input` to the child's stdin and ends it. Returns a function to call when the child has
 * closed: it throws the first stdin error that was not a closed pipe.
 */
export function feedStdin(child: ChildProcessWithoutNullStreams, input: string): () => void {
  let failure: Error | undefined;
  child.stdin.on("error", (err: NodeJS.ErrnoException) => {
    if (!CLOSED_PIPE_CODES.has(err.code)) failure ??= err;
  });
  child.stdin.end(input);
  return () => {
    if (failure) throw failure;
  };
}
