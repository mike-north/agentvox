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
 * Because the file holds an API key it is kept owner-only: a looser mode is narrowed when the file
 * is read and the caller is told, rather than refusing to start (the exposure is closed from now
 * on, and the user is told to consider the key seen).
 *
 * The voice settings can be read again while the bridge runs, so a key added after start-up
 * reaches the next call without a restart.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import type { VoiceSettings } from "./config.js";
import { PRIVATE_FILE_MODE, makePrivate } from "./private-files.js";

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

/** Reads the allowed settings from `path`; never throws, never touches `process.env`. */
export function readUserEnvFile(path: string = userEnvFilePath()): UserEnvFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { file: null, values: {}, tightened: false };
  }
  const tightened = makePrivate(path, PRIVATE_FILE_MODE);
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

/**
 * The `.env` files in `cwd` and up to {@link MAX_DEPTH} parents that set any Agent Vox setting,
 * excluding the user's own settings file at `userFile`. Used to tell someone who kept their keys
 * in a project where they now go. Reports names only.
 */
export function ignoredProjectEnvFiles(
  cwd: string,
  userFile: string = userEnvFilePath(),
): IgnoredProjectEnvFile[] {
  const found: IgnoredProjectEnvFile[] = [];
  let dir = cwd;
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    const file = join(dir, ".env");
    if (file !== userFile) {
      try {
        const values = pick(parseEnv(readFileSync(file, "utf8")));
        const names = ENV_FILE_SETTINGS.filter((name) => values[name] !== undefined);
        if (names.length > 0) found.push({ file, names });
      } catch {
        // No readable file here.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}
