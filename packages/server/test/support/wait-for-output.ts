/**
 * Waits for a line of a child's output to arrive, for tests that assert on what a started process
 * printed.
 *
 * A child's start-up lines are separate `write` calls, and the parent receives them in `data`
 * chunks cut wherever the pipe happened to be read: a later line can arrive in a later chunk than
 * an earlier one. A test therefore waits for the line it asserts on (or, for an absence, for a line
 * the process prints after the one that must be missing), never for an earlier line.
 */

/** Resolves once `read()` contains `needle`; throws, naming the needle and the output, on timeout. */
export async function waitForOutput(
  read: () => string,
  needle: string,
  { timeoutMs = 10_000, pollMs = 25 }: { timeoutMs?: number; pollMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!read().includes(needle)) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${String(timeoutMs)}ms waiting for ${JSON.stringify(needle)} in:\n${read()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
