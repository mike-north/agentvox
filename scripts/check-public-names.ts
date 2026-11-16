/**
 * The public-names guard.
 *
 * Public content describes the project in project terms and never says who decided something, so the
 * maintainer's personal name appears in no tracked text file except where a name belongs by
 * convention: author, owner and copyright fields and a test fixture of such a field. The same
 * guard refuses the maintainer's local home path, which names the person and a machine and is
 * useless to a reader. Every other mention is reported with its file and line.
 *
 * This is the repository-wide, editorial half of one rule. Its product half is
 * `packages/server/test/no-built-in-user-name.test.ts`: the bridge has no built-in user, so nothing
 * the package ships may name one. That test says why shipped code stays clear of the name; this
 * guard keeps the repository's prose, comments and tests clear of it. Neither subsumes the other:
 * this guard allows the byline fields the shipped-code test also never sees, and the test checks the
 * built bundle's inputs even if this allowlist were widened.
 *
 * Each allowlist entry is one file plus the exact line shape that may
 * hold the name, so a mention elsewhere in an allowlisted file is still refused.
 *
 * Run it with Node's native type stripping: `node scripts/check-public-names.ts [rootDir]`.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * The maintainer's first name, the one value this guard forbids. It is kept here, in one place, so
 * the allowlist and the error message are derived from it; it is the only reason this file names a
 * person at all.
 */
export const FORBIDDEN_NAME = "Mike";

/** The maintainer's local home directory; a path into it belongs on one machine only. */
export const PRIVATE_HOME_PATH = "/Users/mnorth";

const MENTION = new RegExp(`\\b${FORBIDDEN_NAME}\\b|${PRIVATE_HOME_PATH}(?![\\w-])`);

/** A line shape that may hold the name in one file, or in every file whose path matches. Add an entry only when a file needs one. */
interface AllowedMention {
  /** Repository-relative path, or a pattern for a family of generated files. */
  readonly path: string | RegExp;
  /** The whole line, as it is allowed to read. */
  readonly line: RegExp;
}

/** Escapes text for use inside a regular expression. */
function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const FULL_NAME = `${FORBIDDEN_NAME} North`;
const EMAIL = "michael.l.north@gmail.com";
const MANIFEST_NAME = new RegExp(`^\\s*"name": "${literal(FULL_NAME)}"$`);
const PACKAGE_AUTHOR = new RegExp(`^ {2}"author": "${literal(FULL_NAME)} <${literal(EMAIL)}>",$`);
const COPYRIGHT = new RegExp(`^Copyright \\(c\\) 2026 ${literal(FULL_NAME)}$`);

/** Where the name may appear, and in which line shape. Keep every entry as narrow as it can be. */
export const ALLOWED_MENTIONS: readonly AllowedMention[] = [
  { path: ".claude-plugin/marketplace.json", line: MANIFEST_NAME },
  { path: ".claude/skills/vox-dev/.claude-plugin/plugin.json", line: MANIFEST_NAME },
  { path: "agent-plugins/agentvox/.claude-plugin/plugin.json", line: MANIFEST_NAME },
  // Generated host manifests retain the release byline, never a prose attribution.
  { path: "agent-plugins/agentvox/.plugin/plugin.json", line: MANIFEST_NAME },
  { path: "marketplace.json", line: MANIFEST_NAME },
  {
    path: "agent-plugins/agentvox/.codex-plugin/plugin.json",
    line: new RegExp(`^ {2}"author": \\{ "name": "${literal(FULL_NAME)}" \\},?$`),
  },
  {
    path: "aipm.workspace.ts",
    line: new RegExp(`^ {4}owner: \\{ name: "${literal(FULL_NAME)}" \\},$`),
  },
  { path: "LICENSE", line: COPYRIGHT },
  { path: "packages/server/LICENSE", line: COPYRIGHT },
  { path: "packages/contracts/package.json", line: PACKAGE_AUTHOR },
  { path: "packages/server/package.json", line: PACKAGE_AUTHOR },
  // The fixture manifest the plugin-version sync test writes, shaped like the real byline.
  {
    path: "scripts/sync-plugin-versions.test.ts",
    line: new RegExp(`^ {4}"name": "${literal(FULL_NAME)}"$`),
  },
  // The one test-support value other tests assert the bridge never says.
  {
    path: "packages/server/test/support/former-user-name.ts",
    line: new RegExp(`^export const FORMER_BUILT_IN_USER_NAME = "${literal(FORBIDDEN_NAME)}";$`),
  },
  // This file's own constant.
  {
    path: "scripts/check-public-names.ts",
    line: new RegExp(`^export const FORBIDDEN_NAME = "${literal(FORBIDDEN_NAME)}";$`),
  },
  {
    path: "scripts/check-public-names.ts",
    line: new RegExp(`^export const PRIVATE_HOME_PATH = "${literal(PRIVATE_HOME_PATH)}";$`),
  },
];

function isAllowed(path: string, line: string): boolean {
  return ALLOWED_MENTIONS.some(
    (entry) =>
      (typeof entry.path === "string" ? entry.path === path : entry.path.test(path)) &&
      entry.line.test(line),
  );
}

/**
 * Every mention of the name in `files` (repository-relative paths under `rootDir`) that the
 * allowlist does not cover, as `path:line: text` messages. Files that are missing, not regular
 * files or binary are skipped.
 */
export function findPublicNameProblems(rootDir: string, files: readonly string[]): string[] {
  const problems: string[] = [];
  for (const file of files) {
    const absolute = join(rootDir, file);
    let text: string;
    try {
      if (!lstatSync(absolute).isFile()) continue;
      const bytes = readFileSync(absolute);
      if (bytes.includes(0)) continue;
      text = bytes.toString("utf8");
    } catch {
      continue;
    }
    text.split("\n").forEach((line, index) => {
      if (MENTION.test(line) && !isAllowed(file, line))
        problems.push(
          `${file}:${String(index + 1)}: names ${FORBIDDEN_NAME} or a local home path; describe the project in project terms, not who decided or asked, and use repo-relative paths (${line.trim().slice(0, 100)})`,
        );
    });
  }
  return problems;
}

/** Every file git tracks under `rootDir`. */
export function trackedFiles(rootDir: string): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.split("\0").filter((file) => file !== "");
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const root = resolve(process.argv[2] ?? join(import.meta.dirname, ".."));
  const problems = findPublicNameProblems(root, trackedFiles(root));
  if (problems.length > 0) {
    console.error(`Public text names the maintainer:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    process.exit(1);
  }
  console.log("no tracked text names the maintainer outside byline fields");
}
