/**
 * The Chrome-launch guard.
 *
 * Every Chrome that automation starts must come from the shared launcher
 * ({@link LAUNCHER}), which always passes `--mute-audio`: a Chrome started any other way can play a
 * stand-in voice through the person's speakers. The guard fails on any tracked code, config or
 * workflow file other than the launcher that:
 * - names a Chromium-family browser's binary path (Chrome, Canary, Chrome for Testing, Chromium,
 *   Edge, Brave), including the shell-escaped `Google\ Chrome` form;
 * - carries a flag only an automation launch uses (`--headless`, `--remote-debugging-port`,
 *   `--use-fake-device-for-media-stream`);
 * - spawns a browser-named command (`spawn`, `exec*`, `execa*`, `fork`, `subprocess.*`) or runs
 *   one as a shell command word;
 * - starts one with `open -a <browser>` or `open -b <bundle id>`, as a shell line or as a
 *   spawn/exec/`$.process.run` array (`["open", "-a", "Google Chrome"]`; a plain `["open", url]` is fine);
 * - imports a browser-driving library (`puppeteer`, `playwright`, `chrome-launcher`,
 *   `chrome-remote-interface`, ...), which locates and starts Chrome itself;
 * - reads `VOX_E2E_CHROME`, the override only the launcher honours.
 *
 * It keys on starting the browser, not on its name: product code that merely addresses the user's
 * own Chrome by name (AppleScript naming "Google Chrome") is not a launch and is not flagged.
 *
 * **Limit.** The scan is line-based and uses regular expressions, so it cannot follow data flow:
 * a path computed from pieces, read from a file or an environment variable other than
 * `VOX_E2E_CHROME`, or a command split across lines, can still start Chrome unseen. The guard
 * catches the common and accidental bypasses; it is not a proof. This file, its test and the
 * launcher's test hold the patterns as fixtures and are skipped.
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

/** Files that can start a process: code in any language, package scripts, workflows, Makefiles. */
const CODE_FILE = /(?:\.(?:[cm]?[jt]sx?|sh|bash|zsh|py|json|ya?ml)|(?:^|\/)(?:GNUmakefile|[Mm]akefile))$/;
const LOCKFILE = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json)$/;
const SELF = /^scripts\/check-chrome-launch-guard(?:\.test)?\.ts$/;

/** App names of the Chromium-family browsers, in their plain and shell-escaped (`Google\ Chrome`) spellings. */
const BROWSER_APP = String.raw`(?:Google[ \\]+Chrome(?:[ \\]+(?:Canary|for[ \\]+Testing|Beta|Dev))?|Chromium|Microsoft[ \\]+Edge(?:[ \\]+\w+)?|Brave[ \\]+Browser(?:[ \\]+\w+)?|Arc\b)`;
/** Executable names of the same browsers on a PATH. */
const BROWSER_COMMAND = String.raw`(?:google-chrome(?:-stable|-beta|-unstable)?|chromium(?:-browser)?|chrome|microsoft-edge(?:-stable|-beta|-dev)?|brave(?:-browser)?|msedge)`;
/** Bundle ids of the same browsers, as `open -b` takes them. */
const BROWSER_BUNDLE = String.raw`(?:com\.google\.Chrome(?:\.\w+)?|org\.chromium\.Chromium|com\.microsoft\.edgemac(?:\.\w+)?|com\.brave\.Browser(?:\.\w+)?|company\.thebrowser\.Browser)`;
const SPAWNERS = String.raw`(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork|execa|execaSync|execaCommand|execaCommandSync)`;

const BYPASS_PATTERNS: readonly RegExp[] = [
  // The binary's path inside an app bundle.
  new RegExp(String.raw`Contents\/MacOS\/(?:${BROWSER_APP}|msedge)`),
  // The flags only an automation launch carries.
  /--headless\b/,
  /--remote-debugging-port\b/,
  /--use-fake-device-for-media-stream\b/,
  // A browser-named command handed to a spawner (Node) or subprocess (Python).
  new RegExp(String.raw`\b${SPAWNERS}\(\s*["'\x60](?:[\w./-]*\/)?${BROWSER_COMMAND}\b`, "i"),
  new RegExp(String.raw`\bsubprocess\.\w+\(\s*\[?\s*["'](?:[\w./-]*\/)?${BROWSER_COMMAND}\b`, "i"),
  // A browser-named command used as a shell command word.
  new RegExp(String.raw`(?:^|[\s;&|(])${BROWSER_COMMAND}\s+(?:--?[a-z]|["'$/~.]|about:|https?:)`, "i"),
  // macOS `open -a <app>` / `open -b <bundle id>`, which starts the browser too.
  new RegExp(String.raw`\bopen\s+(?:-\w+\s+)*-\w*a\s+["']?${BROWSER_APP}`),
  new RegExp(String.raw`\bopen\s+(?:-\w+\s+)*-\w*b\s+["']?${BROWSER_BUNDLE}`),
  // The same `open -a` / `-b` / `-na` in array form, as spawn, execFile and the plugin's
  // `$.process.run` take it. A plain `["open", url]` has no -a or -b and is not matched.
  new RegExp(String.raw`["'\x60]open["'\x60]\s*,\s*\[\s*(?:["'\x60]-\w+["'\x60]\s*,\s*)*["'\x60]-\w*[ab]["'\x60]\s*,\s*["'\x60]?(?:${BROWSER_APP}|${BROWSER_BUNDLE})`),
  new RegExp(String.raw`\[\s*["'\x60]open["'\x60]\s*,\s*(?:["'\x60]-\w+["'\x60]\s*,\s*)*["'\x60]-\w*[ab]["'\x60]\s*,\s*["'\x60]?(?:${BROWSER_APP}|${BROWSER_BUNDLE})`),
  // Libraries that locate and start Chrome themselves, so their path is computed out of sight.
  /(?:\bfrom\s+|\bimport\s*\(?\s*|\brequire\(\s*)["'](?:puppeteer(?:-core|-extra)?|playwright(?:-core|-chromium)?|@playwright\/test|chrome-launcher|chrome-remote-interface)(?:\/[^"']*)?["']/,
  /^\s*(?:from|import)\s+(?:playwright|pyppeteer|selenium)\b/,
  // The launcher's own binary-path override.
  /\bVOX_E2E_CHROME\b/,
];

/** Finds every Chrome launch in one file's text; the launcher itself is never flagged. */
export function findChromeLaunchBypasses(file: string, text: string): ChromeLaunchBypass[] {
  if (file === LAUNCHER || file === LAUNCHER_TEST || SELF.test(file) || LOCKFILE.test(file) || !CODE_FILE.test(file)) return [];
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
