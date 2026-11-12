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
import { chmodSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The bridge's per-user state directory: its `.env`, its logs and its events. */
export const AGENTVOX_HOME = join(homedir(), ".agentvox");

/** Directory permission for private state: only the owner may list or enter. */
export const PRIVATE_DIR_MODE = 0o700;

/** File permission for private state: only the owner may read or write. */
export const PRIVATE_FILE_MODE = 0o600;

/** Bits that grant anything to the group or to everyone else: read, write or execute. */
const GROUP_AND_OTHER = 0o077;

/**
 * Whether `path` exists and its permissions grant anything (read, write or execute) to its group
 * or to other users. A missing path grants nothing. Always false on Windows, where file modes do
 * not describe who can read a file, so there is nothing to narrow or warn about.
 */
export function grantsOthersAccess(path: string): boolean {
  if (process.platform === "win32") return false;
  try {
    return (statSync(path).mode & GROUP_AND_OTHER) !== 0;
  } catch {
    return false;
  }
}

/**
 * Removes every group and other permission from `path`, keeping the owner's as they are: a file
 * the owner made read-only stays read-only. Returns true when the path granted others access and
 * no longer does; false when it was already private, is missing, is a symlink or other special
 * path, or could not be changed. A symlink never grants authority to change its target.
 */
export function makePrivate(path: string): boolean {
  if (process.platform === "win32") return false;
  try {
    const entry = lstatSync(path);
    if ((!entry.isFile() && !entry.isDirectory()) || (entry.mode & GROUP_AND_OTHER) === 0) return false;
    chmodSync(path, entry.mode & 0o700);
    return true;
  } catch {
    return false;
  }
}

/** Options for {@link ensurePrivateDir}. */
export interface EnsurePrivateDirOptions {
  /**
   * Also narrow `dir` when it already exists. Off by default, so a directory the user named and
   * that is not the bridge's own (a home or a shared folder) is never changed; only directories the
   * bridge creates, or ones that are its own by definition, are narrowed.
   */
  readonly narrowExisting?: boolean;
}

/**
 * Creates `dir` (and any missing parents) owner-only. A directory that already exists is narrowed
 * only when `narrowExisting` is set. Never throws; a directory that cannot be created is left for
 * the first write to fail on.
 */
export function ensurePrivateDir(dir: string, { narrowExisting = false }: EnsurePrivateDirOptions = {}): void {
  let created: string | undefined;
  try {
    created = mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  } catch {
    return;
  }
  if (created !== undefined || narrowExisting) makePrivate(dir);
}
