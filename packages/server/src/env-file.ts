/**
 * Finds and loads the bridge's `.env` file: the OpenAI key and project, and the mailbox's bucket
 * and region, all live in the same file.
 *
 * The file is always read when one is found, even if some of its variables are already set in the
 * shell: Node's `process.loadEnvFile` never overrides a variable that is already set, so the shell
 * wins for the variables it sets and the file fills in the rest. Only the first file found is
 * loaded.
 *
 * The voice settings can also be read again while the bridge runs, from the same file under the
 * same rule, so a key added to `.env` after start-up reaches the next call without a restart.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import type { VoiceSettings } from "./config.js";

/** How many directories above `cwd` are searched for a `.env`. */
const MAX_DEPTH = 6;

/**
 * Where a `.env` is looked for, in order: `cwd` and up to {@link MAX_DEPTH} parents, then
 * `packageRoot`, then the repository root two levels above it.
 */
export function dotEnvCandidates(cwd: string, packageRoot: string): string[] {
  const candidates: string[] = [];
  let dir = cwd;
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    candidates.push(join(dir, ".env"));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  candidates.push(join(packageRoot, ".env"), join(packageRoot, "..", "..", ".env"));
  return candidates;
}

/**
 * Loads the first readable `.env` among {@link dotEnvCandidates} into `process.env` without
 * overriding variables already set. Returns the file it loaded, or null when none was found;
 * never throws (an unreadable file is skipped).
 */
export function loadDotEnv(cwd: string, packageRoot: string): string | null {
  for (const file of dotEnvCandidates(cwd, packageRoot)) {
    if (!existsSync(file)) continue;
    try {
      process.loadEnvFile(file);
      return file;
    } catch {
      // ignore unreadable env files and keep looking
    }
  }
  return null;
}

/** The two voice settings as an environment gives them; an unset variable reads as null. */
export function voiceSettingsFrom(env: Readonly<Record<string, string | undefined>>): VoiceSettings {
  return { openaiApiKey: env["OPENAI_API_KEY"] ?? null, openaiProjectId: env["OPENAI_PROJECT_ID"] ?? null };
}

/**
 * The voice settings as they are now: `shell`'s values where it set them, otherwise the first
 * readable `.env` among {@link dotEnvCandidates}, read afresh. `shell` is the environment as it was
 * before any `.env` was loaded, so a value that came from the file can be replaced by the file's
 * new one. Only these two settings are read; `process.env` is left alone. Never throws.
 */
export function rereadVoiceSettings(
  cwd: string,
  packageRoot: string,
  shell: Readonly<Record<string, string | undefined>>,
): VoiceSettings {
  const fromShell = voiceSettingsFrom(shell);
  let fromFile: VoiceSettings = { openaiApiKey: null, openaiProjectId: null };
  for (const file of dotEnvCandidates(cwd, packageRoot)) {
    if (!existsSync(file)) continue;
    try {
      fromFile = voiceSettingsFrom(parseEnv(readFileSync(file, "utf8")));
      break;
    } catch {
      // ignore unreadable env files and keep looking, as loading does
    }
  }
  return {
    openaiApiKey: fromShell.openaiApiKey ?? fromFile.openaiApiKey,
    openaiProjectId: fromShell.openaiProjectId ?? fromFile.openaiProjectId,
  };
}
