/**
 * The Chrome-launch guard.
 *
 * Every Chrome that automation starts must come from the shared launcher
 * ({@link LAUNCHER}), which always passes `--mute-audio`: a Chrome started any other way can play a
 * stand-in voice through the person's speakers. The guard fails on any tracked code file other than
 * the launcher that names the Chrome binary's path, or that carries the flags only an automation
 * launch uses (`--headless`, `--remote-debugging-port`, `--use-fake-device-for-media-stream`), or
 * that spawns a Chrome-named command.
 *
 * It keys on starting the binary, not on the app's name: product code that merely addresses the
 * user's own Chrome by name (AppleScript naming "Google Chrome") is not a launch and is not flagged.
 * The scan is line-based. This file, its test and the launcher's test hold the patterns as fixtures and are skipped.
 *
 * Run it with Node's native type stripping: `node scripts/check-chrome-launch-guard.ts [rootDir]`.
 */
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** The one module allowed to start Chrome, named in every failure message. */
export const LAUNCHER = "packages/server/e2e/harness/headless-chrome.ts";

/** The launcher's own unit test spells the flags it owns, to assert on them. */
const LAUNCHER_TEST = "packages/server/test/e2e/headless-chrome.test.ts";

/** One line that starts Chrome outside the launcher. */
export interface ChromeLaunchBypass {
  /** Path relative to the repository root. */
  readonly file: string;
  /** 1-based line number. */
  readonly line: number;
  /** The offending line, trimmed. */
  readonly text: string;
}

const CODE_FILE = /\.(?:[cm]?[jt]s|sh|bash|zsh)$/;
const SELF = /^scripts\/check-chrome-launch-guard(?:\.test)?\.ts$/;
const BYPASS_PATTERNS: readonly RegExp[] = [
  /Contents\/MacOS\/(?:Google Chrome|Chromium)/,
  /--headless\b/,
  /--remote-debugging-port\b/,
  /--use-fake-device-for-media-stream\b/,
  /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\(\s*["'`](?:[\w./-]*\/)?(?:google-chrome|chromium|chrome)\b/i,
];

/** Finds every Chrome launch in one file's text; the launcher itself is never flagged. */
export function findChromeLaunchBypasses(file: string, text: string): ChromeLaunchBypass[] {
  if (file === LAUNCHER || file === LAUNCHER_TEST || SELF.test(file) || !CODE_FILE.test(file)) return [];
  const found: ChromeLaunchBypass[] = [];
  text.split("\n").forEach((raw, index) => {
    if (BYPASS_PATTERNS.some((p) => p.test(raw))) found.push({ file, line: index + 1, text: raw.trim() });
  });
  return found;
}

/** Scans every tracked code file under `rootDir`. */
export async function scanTrackedFiles(rootDir: string): Promise<ChromeLaunchBypass[]> {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: rootDir, encoding: "utf8" })
    .split("\0")
    .filter((f) => f !== "");
  const all: ChromeLaunchBypass[] = [];
  for (const file of files) {
    let content: Buffer;
    try {
      content = await readFile(join(rootDir, file));
    } catch {
      continue; // listed but deleted in the working tree
    }
    all.push(...findChromeLaunchBypasses(file, content.toString("utf8")));
  }
  return all;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const root = resolve(process.argv[2] ?? join(import.meta.dirname, ".."));
  const bypasses = await scanTrackedFiles(root);
  if (bypasses.length > 0) {
    console.error(`These files start Chrome without the shared launcher. Use ${LAUNCHER}, which always passes --mute-audio:`);
    for (const b of bypasses) console.error(`  ${b.file}:${String(b.line)}  ${b.text}`);
    process.exit(1);
  }
  console.log(`Every Chrome launch goes through ${LAUNCHER}.`);
}
