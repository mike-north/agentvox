/**
 * A throwaway home directory for each bridge a test starts, so its private socket
 * (`<home>/.agentvox/run/<port>.sock`) lives under the OS temp directory and never at the real
 * user's path, where a live bridge may be carrying a call.
 *
 * `mkdtemp` creates the directory owner-only, as a real home would need to be for the bridge's
 * checks to pass. The prefix is short because the socket path must fit the platform's limit.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A new, empty, owner-only home directory under the OS temp directory. */
export function privateHome(): string {
  return mkdtempSync(join(tmpdir(), "vh-"));
}
