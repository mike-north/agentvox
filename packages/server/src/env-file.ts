/**
 * The bridge's settings file, `~/.agentvox/.env`: the OpenAI key and project, the mailbox's
 * bucket and region, the user's name and the log settings.
 *
 * This is the only `.env` the bridge reads. A project's `.env`, in the session's directory or any
 * parent, belongs to someone else's code: reading it would let a repository the user merely opened
 * choose where their key and microphone audio go. The package's own directory is not read either.
 *
 * The file is read, never merged into `process.env`, and only the settings in
 * {@link ENV_FILE_SETTINGS} are taken from it. A variable such as `OPENAI_BASE_URL`, `NODE_OPTIONS`
 * or `AWS_ENDPOINT_URL` in the file therefore changes nothing in the bridge or its children. The
 * shell wins over the file for every setting it sets, so the file only fills gaps.
 *
 * Because the file holds an API key it is kept owner-only: the bridge's operational reader narrows
 * a looser mode and tells the caller, rather than refusing to start (the exposure is closed from
 * now on, and the user is told to consider the key seen). Diagnostic reads use a bounded helper
 * that leaves the file unchanged so they can report its existing permissions.
 *
 * Only a small regular file is loaded. Symlinks to regular files remain supported, but a pipe,
 * device or oversized file is ignored so neither startup nor a live reread can block or consume
 * unbounded memory.
 *
 * The voice settings can be read again while the bridge runs, so a key added after start-up
 * reaches the next call without a restart.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import type { VoiceSettings } from "./config.js";
import { userNameSetting, type UserNameSetting } from "./core/user-name.js";
import { makePrivate } from "./private-files.js";

/**
 * Every setting the bridge takes from the settings file or the shell; no other variable is ever
 * taken from the file. `VOX_PORT` is not here: the bridge's port is the `--port` option, and the
 * `VOX_PORT` the commands read is the shell's.
 */
export const ENV_FILE_SETTINGS = [
  "OPENAI_API_KEY",
  "OPENAI_PROJECT_ID",
  "VOX_MAILBOX_BUCKET",
  "AWS_REGION",
  "VOX_USER_NAME",
  "VOX_LOG_TRANSCRIPT",
  "VOX_EVENTS_DIR",
] as const;

/** The name of one of {@link ENV_FILE_SETTINGS}. */
export type SettingName = (typeof ENV_FILE_SETTINGS)[number];

/** Settings by name; a setting that is not set is absent. */
export type Settings = Readonly<Partial<Record<SettingName, string>>>;

/** How many directories above `cwd` are searched for a project `.env` to point out. */
const MAX_DEPTH = 6;

/**
 * The largest settings file the bridge loads or inspects. A real settings file is a few hundred
 * bytes; the limit keeps startup, live rereads and diagnostics bounded if the path is replaced.
 */
const MAX_ENV_FILE_BYTES = 64 * 1024;

/** Where the user's settings file is: `.agentvox/.env` under `home`. */
export function userEnvFilePath(home: string = homedir()): string {
  return join(home, ".agentvox", ".env");
}

function pick(
  source: Readonly<Record<string, string | undefined>>,
): Partial<Record<SettingName, string>> {
  const out: Partial<Record<SettingName, string>> = {};
  for (const name of ENV_FILE_SETTINGS) {
    const value = source[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/** What reading the settings file found. */
export interface UserEnvFile {
  /** The file that was read, or null when there is none (or it could not be read). */
  readonly file: string | null;
  /** The allowed settings the file sets. */
  readonly values: Settings;
  /** True when the file could be read by other users and has been narrowed to the owner. */
  readonly tightened: boolean;
}

/**
 * The text in a small regular file, or null when `path` cannot be read safely. The opened object is
 * checked through its descriptor, so a symlink is supported without a path check/read race. The
 * nonblocking open prevents a pipe from waiting before its type is known, no non-regular descriptor
 * is read, and the fixed buffer bounds a regular file that grows while it is read. Never throws.
 */
function boundedRegularFileText(path: string): string | null {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > MAX_ENV_FILE_BYTES) return null;

    const bytes = Buffer.alloc(MAX_ENV_FILE_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (read === 0) return bytes.toString("utf8", 0, length);
      length += read;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Settings are best-effort; a close error must not break the reader's never-throw contract.
      }
    }
  }
}

/**
 * Reads the allowed settings from a small regular file at `path`; never throws and never touches
 * `process.env`.
 */
export function readUserEnvFile(path: string = userEnvFilePath()): UserEnvFile {
  const text = boundedRegularFileText(path);
  if (text === null) {
    return { file: null, values: {}, tightened: false };
  }
  const tightened = makePrivate(path);
  try {
    return { file: path, values: pick(parseEnv(text)), tightened };
  } catch {
    return { file: path, values: {}, tightened };
  }
}

/**
 * The settings as they are: the shell's value where it set one, otherwise the file's. Only
 * {@link ENV_FILE_SETTINGS} are carried; nothing else in the shell is returned.
 */
export function resolveSettings(
  shell: Readonly<Record<string, string | undefined>>,
  file: Settings,
): Settings {
  return { ...file, ...pick(shell) };
}

/** The two voice settings as a set of settings gives them; an unset one reads as null. */
export function voiceSettingsFrom(
  settings: Readonly<Record<string, string | undefined>>,
): VoiceSettings {
  return {
    openaiApiKey: settings["OPENAI_API_KEY"] ?? null,
    openaiProjectId: settings["OPENAI_PROJECT_ID"] ?? null,
  };
}

/**
 * The voice settings as they are now: `shell`'s values where it set them, otherwise the settings
 * file at `path`, read afresh. Never throws.
 */
export function rereadVoiceSettings(
  shell: Readonly<Record<string, string | undefined>>,
  path: string = userEnvFilePath(),
): VoiceSettings {
  return voiceSettingsFrom(resolveSettings(shell, readUserEnvFile(path).values));
}

/** A project `.env` that sets Agent Vox settings the bridge no longer reads from there. */
export interface IgnoredProjectEnvFile {
  readonly file: string;
  /** Which of {@link ENV_FILE_SETTINGS} the file sets; never their values. */
  readonly names: readonly SettingName[];
}

/** The line that sets `name`: optional `export`, the name, then `=`. Comments never match. */
function settingLine(name: SettingName): RegExp {
  return new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=`, "m");
}

/** The Agent Vox settings a `.env` file sets, by name; the values are never parsed or reported. */
const SETTING_LINES: readonly (readonly [SettingName, RegExp])[] = ENV_FILE_SETTINGS.map((name) => [name, settingLine(name)]);

/**
 * The text of `file` for a read-only scan, or null when it is not a plain, small regular file. The
 * file is not followed if it is a symlink and is never opened if it is a pipe or a device, so a
 * planted `.env` cannot make the scan block or grow without bound. Nothing about the file is
 * changed (its mode included).
 */
function scannableEnvText(file: string): string | null {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > MAX_ENV_FILE_BYTES) return null;
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * The names of the Agent Vox settings that `file` sets, or none when it cannot be scanned (see
 * {@link scannableEnvText}); the contents are matched line by line and only names are kept.
 */
function settingsNamedIn(file: string): SettingName[] {
  const text = scannableEnvText(file);
  if (text === null) return [];
  return SETTING_LINES.filter(([, line]) => line.test(text)).map(([name]) => name);
}

/**
 * The text of the user's own settings file for a read-only check, or null when what it names is not
 * a small regular file. Unlike {@link scannableEnvText} it follows a symlink, as loading the file
 * does (a dotfiles manager may link it), but the guard holds on the opened target: a pipe or device
 * behind the link is never read and an oversized file is skipped, so the check cannot block.
 * Nothing about the file is changed (its mode included).
 */
function ownSettingsText(file: string): string | null {
  return boundedRegularFileText(file);
}

/**
 * The allowed settings in the user's settings file, parsed without changing the file. An empty
 * result means it sets none or cannot be read (see {@link ownSettingsText}). This is for
 * diagnostics that must report the file as it is; operational reads use {@link readUserEnvFile}
 * so a file containing secrets becomes owner-only.
 */
export function settingsSetIn(file: string): Settings {
  const text = ownSettingsText(file);
  if (text === null) return {};
  try {
    return pick(parseEnv(text));
  } catch {
    return {};
  }
}

/** The `VOX_USER_NAME` in the user's settings file, read without changing the file. */
export function userNameSetIn(file: string): string | undefined {
  return settingsSetIn(file).VOX_USER_NAME;
}

/**
 * The configured `VOX_USER_NAME` as `vox start` resolves it (the shell's value where it set one,
 * else the settings file's), with the setting named by where it came from, so the warning where
 * the bridge starts and doctor's note read the same: `VOX_USER_NAME` for the shell's,
 * `VOX_USER_NAME in ~/.agentvox/.env` for the file's.
 */
export function configuredUserName(
  shell: Readonly<Record<string, string | undefined>>,
  fileValue: string | undefined,
): UserNameSetting {
  const fromShell = shell["VOX_USER_NAME"];
  if (fromShell !== undefined) return userNameSetting(fromShell, "VOX_USER_NAME");
  return userNameSetting(fileValue, "VOX_USER_NAME in ~/.agentvox/.env");
}

/**
 * The `.env` files in `cwd` and up to {@link MAX_DEPTH} parents that set any Agent Vox setting,
 * excluding the user's own settings file at `userFile`. Used to tell someone who kept their keys
 * in a project where they now go. Reports names only.
 */
export function ignoredProjectEnvFiles(cwd: string, userFile: string = userEnvFilePath()): IgnoredProjectEnvFile[] {
  const found: IgnoredProjectEnvFile[] = [];
  let dir = cwd;
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    const file = join(dir, ".env");
    if (file !== userFile) {
      const names = settingsNamedIn(file);
      if (names.length > 0) found.push({ file, names });
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}
