/**
 * What the third-party `skills` CLI offers a user who installs from this repository, shown by the
 * real CLI (the exactly pinned devDependency `skills`), not inferred from files.
 *
 * Users run `npx skills add mike-north/agentvox`. That CLI ignores the plugin manifests: it walks
 * the repository for `SKILL.md` files, `.claude/skills/` included, and hides those whose
 * frontmatter has `metadata.internal: true` unless `INSTALL_INTERNAL_SKILLS=1`. A user must be
 * offered the user plugin's `ready-call`, `voice-etiquette`, `voice-shell-session` and `vox-feedback` only.
 *
 * Each run lists (`add <path> --list`) the repository root as a local path in a throwaway working
 * directory and `HOME`, with telemetry off; the CLI installs nothing in that mode.
 *
 * @see https://github.com/vercel-labs/skills (`add --list`, `metadata.internal`, `INSTALL_INTERNAL_SKILLS`;
 *   in the pinned 1.7.6, the `metadata?.internal === true` test in `dist/cli.mjs`)
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";

const REPO = resolve(import.meta.dirname, "..");
const SKILLS_BIN = createRequire(import.meta.url).resolve("skills/bin/cli.mjs");

/** The published workflows are discoverable; contributor workflows remain internal. */
const USER_SKILLS = ["ready-call", "voice-etiquette", "voice-shell-session", "vox-feedback"];
const CONTRIBUTOR_SKILLS = [
  "add-changeset",
  "preview-companion-page",
  "release",
  "run-agentvox-locally",
];

/** The skill names the CLI lists for `REPO`, in the order listed. */
function listedSkills(env: Record<string, string>): string[] {
  const scratch = mkdtempSync(join(tmpdir(), "vox-skills-cli-"));
  const result = spawnSync(process.execPath, [SKILLS_BIN, "add", REPO, "--list"], {
    cwd: scratch,
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: scratch,
      CI: "1",
      NO_COLOR: "1",
      DISABLE_TELEMETRY: "1",
      DO_NOT_TRACK: "1",
      ...env,
    },
  });
  const output = stripVTControlCharacters(`${result.stdout}${result.stderr}`);
  expect(result.status, output).toBe(0);
  const afterHeading = output.split("Available Skills")[1] ?? "";
  // Each skill is a name line, then its description indented one step further.
  return afterHeading.match(/^│ {4}\S+$/gm)?.map((line) => line.slice(1).trim()) ?? [];
}

describe("the skills CLI's listing of this repository", () => {
  it("offers only the user plugin's skills, not the contributor skills", () => {
    expect(listedSkills({})).toEqual(USER_SKILLS);
  });

  it("lists every skill, contributor ones included, once internal skills are asked for", () => {
    expect(listedSkills({ INSTALL_INTERNAL_SKILLS: "1" }).sort()).toEqual(
      [...USER_SKILLS, ...CONTRIBUTOR_SKILLS].sort(),
    );
  });
});
