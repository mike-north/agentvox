/**
 * User-only storage for what the bridge keeps on the laptop: the `~/.agentvox` directory, the
 * event log and the user's `.env` hold spoken text, working directories and API keys, so no other
 * account on the machine may read them.
 *
 * Responsibilities: creating a directory so that only its owner can enter it (`0700`), and
 * narrowing a file or directory that already exists with looser permissions. It decides nothing
 * about what is stored or when; callers say which paths are private.
 *
 * Invariant: nothing here throws. A path that cannot be tightened (not ours, read-only volume) is
 * reported as such so the caller can warn, but never stops the bridge, which must keep serving a
 * call.
 */
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The bridge's per-user state directory: its `.env`, its logs and its events. */
export const AGENTVOX_HOME = join(homedir(), ".agentvox");

/** Directory permission for private state: only the owner may list or enter. */
export const PRIVATE_DIR_MODE = 0o700;

/** File permission for private state: only the owner may read or write. */
export const PRIVATE_FILE_MODE = 0o600;

/** Bits that grant anything to the group or to everyone else. */
const GROUP_AND_OTHER = 0o077;

/**
 * Whether `path` exists and grants any access to its group or to other users. A missing path is
 * not exposed.
 */
export function isReadableByOthers(path: string): boolean {
  try {
    return (statSync(path).mode & GROUP_AND_OTHER) !== 0;
  } catch {
    return false;
  }
}

/**
 * Narrows `path` to `mode`, dropping every group and other permission. Returns true when the path
 * was exposed and is now private; false when it was already private, is missing, or could not be
 * changed.
 */
export function makePrivate(path: string, mode: number): boolean {
  if (!isReadableByOthers(path)) return false;
  try {
    chmodSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates `dir` (and any missing parents) owner-only, and narrows it if it already exists with
 * wider permissions. Never throws; a directory that cannot be created is left for the first write
 * to fail on, as before.
 */
export function ensurePrivateDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  } catch {
    return;
  }
  makePrivate(dir, PRIVATE_DIR_MODE);
}
