/**
 * User-only storage for what the bridge keeps on the laptop: the `~/.agentvox` directory, the
 * event log and the user's `.env` hold spoken text, working directories and API keys, so no other
 * account on the machine may read them.
 *
 * Creates owner-only directories (`0700`), narrows paths with looser permissions, and reports the
 * permission outcome for opened files. Callers decide which paths hold private data.
 *
 * Permission changes are best-effort. A read-only volume or a file owned by another account can
 * prevent narrowing, and the bridge must be able to continue serving a call.
 */
import { chmodSync, fchmodSync, lstatSync, mkdirSync, statSync, type Stats } from "node:fs";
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

/** Whether the opened file was already private, was narrowed, or still grants others access. */
export type FilePermissions = "private" | "tightened" | "exposed";

/**
 * Reports the permissions of the regular file opened at `path`. Reading through a symlink leaves
 * its target's mode intact. Narrow only when the path still names the opened file directly, and
 * use the descriptor so a replacement cannot redirect the change.
 */
export function makeOpenedFilePrivate(path: string, descriptor: number, opened: Stats): FilePermissions {
  if (process.platform === "win32" || (opened.mode & GROUP_AND_OTHER) === 0) return "private";
  try {
    const entry = lstatSync(path);
    if (entry.isFile() && entry.dev === opened.dev && entry.ino === opened.ino) {
      fchmodSync(descriptor, entry.mode & 0o700);
      return "tightened";
    }
  } catch {
    // Loading settings is best-effort even on a read-only volume.
  }
  return "exposed";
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
