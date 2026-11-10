/**
 * The port-kill guard.
 *
 * `lsof -ti tcp:<port>` lists every process holding a connection to the port, not only the one
 * listening on it. Each Claude Code session with the vox plugin enabled keeps a connection to the
 * bridge on 7331, so `kill $(lsof -ti tcp:7331)` ends the bridge and every one of those sessions.
 * The listener-only form adds `-sTCP:LISTEN`.
 *
 * The guard fails on any line of a tracked text file (Markdown, skills, scripts, shell files) that
 * runs `lsof` with terse output (`-t`, alone or in a flag cluster such as `-ti`) and selects a
 * network port (`tcp:<port>` or `-i :<port>`) without `-sTCP:LISTEN`. Other ways of picking a
 * process to kill (`pkill`, `killall`, `fuser`) have no tracked instances; add them here if one
 * appears.
 *
 * The scan is line-based, so a command split across lines by a continuation is not seen. This
 * file and its test hold the bad pattern on purpose and are skipped.
 *
 * It also holds the other half of the same rule: the documents that tell someone how to stop the
 * bridge must name `vox stop`, the supported way, so the listener-only `lsof` form stays only as
 * the fallback for a bridge too old to have it ({@link STOP_GUIDANCE_DOCS}).
 *
 * Run it with Node's native type stripping: `node scripts/check-port-kill-guard.ts [rootDir]`.
 */
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** One `lsof` line that would match connected clients as well as the listener. */
export interface UnsafePortKill {
  /** Path relative to the repository root, as given to {@link findUnsafePortKills}. */
  readonly file: string;
  /** 1-based line number. */
  readonly line: number;
  /** The offending line, trimmed. */
  readonly text: string;
}

/** The corrected form shown in every failure message. */
export const SAFE_FORM = "lsof -ti tcp:<port> -sTCP:LISTEN";

/** `-t` as its own flag or inside a cluster (`-ti`, `-nt`), never inside a long option or a word. */
const TERSE_FLAG = /(?:^|\s)-[A-Za-z]*t[A-Za-z]*(?=\s|$)/;
const PORT_SELECTOR = /tcp:\s*\d|-i\s*:\s*\d|-i\s*tcp\b/i;
const LISTEN_ONLY = "-sTCP:LISTEN";
/** The guard's own source and test spell the bad pattern as fixtures. */
const SELF = /^scripts\/check-port-kill-guard(\.test)?\.ts$/;

/** The documents that say how to stop the bridge, each of which must name `vox stop`. */
export const STOP_GUIDANCE_DOCS: readonly string[] = [
  ".claude/skills/run-agentvox-locally/SKILL.md",
  ".claude/rules/live-bridge.md",
  "README.md",
  "packages/server/README.md",
];

/** Returns the {@link STOP_GUIDANCE_DOCS} under `rootDir` whose text does not name `vox stop`. */
export async function findDocsWithoutVoxStop(rootDir: string): Promise<string[]> {
  const missing: string[] = [];
  for (const doc of STOP_GUIDANCE_DOCS) {
    const text = await readFile(join(rootDir, doc), "utf8");
    if (!text.includes("vox stop")) missing.push(doc);
  }
  return missing;
}

/** Finds every unsafe `lsof` port selection in one file's text. */
export function findUnsafePortKills(file: string, text: string): UnsafePortKill[] {
  const found: UnsafePortKill[] = [];
  text.split("\n").forEach((raw, index) => {
    const at = raw.indexOf("lsof");
    const afterLsof = at === -1 ? "" : raw.slice(at);
    if (
      afterLsof !== "" &&
      TERSE_FLAG.test(afterLsof) &&
      PORT_SELECTOR.test(afterLsof) &&
      !afterLsof.includes(LISTEN_ONLY)
    ) {
      found.push({ file, line: index + 1, text: raw.trim() });
    }
  });
  return found;
}

/** Scans every tracked file under `rootDir` that is text. */
export async function scanTrackedFiles(rootDir: string): Promise<UnsafePortKill[]> {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: rootDir, encoding: "utf8" })
    .split("\0")
    .filter((f) => f !== "" && !SELF.test(f) && !f.endsWith("pnpm-lock.yaml"));
  const all: UnsafePortKill[] = [];
  for (const file of files) {
    let content: Buffer;
    try {
      content = await readFile(join(rootDir, file));
    } catch {
      continue; // listed but deleted in the working tree
    }
    if (content.includes(0)) continue; // binary
    all.push(...findUnsafePortKills(file, content.toString("utf8")));
  }
  return all;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const root = resolve(process.argv[2] ?? join(import.meta.dirname, ".."));
  const unsafe = await scanTrackedFiles(root);
  const withoutVoxStop = await findDocsWithoutVoxStop(root);
  if (withoutVoxStop.length > 0) {
    console.error("These documents tell people how to stop the bridge but do not name `vox stop`:");
    for (const doc of withoutVoxStop) console.error(`  ${doc}`);
  }
  if (unsafe.length > 0) {
    console.error(
      "lsof without -sTCP:LISTEN also matches every client connected to the port (for the bridge, every Claude Code session with the plugin). Use the listener-only form: " +
        SAFE_FORM,
    );
    for (const u of unsafe) console.error(`  ${u.file}:${String(u.line)}  ${u.text}`);
  }
  if (unsafe.length > 0 || withoutVoxStop.length > 0) process.exit(1);
  console.log(
    "No lsof port selection matches more than the listener, and the stop guidance names vox stop.",
  );
}
