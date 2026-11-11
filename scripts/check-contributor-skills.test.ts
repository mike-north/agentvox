/**
 * Tests for the contributor-skills guard: every case but the first plants one drift in a throwaway
 * copy of the repository's `.claude/skills/` and the user plugin's skills, and expects it named.
 *
 * Expected outcomes follow Claude Code's loading rules: a folder under a project's `.claude/skills/`
 * with `.claude-plugin/plugin.json` loads as a skills-directory plugin namespaced by the manifest's
 * `name`; any other folder there with a `SKILL.md` loads as a plain project skill; a `SKILL.md` at a
 * plugin folder's root loads as a plain skill where plugins are blocked.
 *
 * @see https://code.claude.com/docs/en/plugins/loading (skills-directory plugins)
 * @see https://code.claude.com/docs/en/skills (where skills load)
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { findContributorSkillProblems } from "./check-contributor-skills.ts";

const md = String.raw;

const REPO = resolve(import.meta.dirname, "..");
const SCRIPT = resolve(import.meta.dirname, "check-contributor-skills.ts");

/** A throwaway root with this repository's `.claude/skills/` and the user plugin's `skills/`. */
function copyOfRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "vox-contributor-skills-"));
  cpSync(join(REPO, ".claude", "skills"), join(root, ".claude", "skills"), { recursive: true });
  cpSync(join(REPO, "agent-plugins", "vox", "skills"), join(root, "agent-plugins", "vox", "skills"), {
    recursive: true,
  });
  return root;
}

function plant(root: string, relativePath: string, text: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function skill(name: string): string {
  return md`---
name: ${name}
description: A planted skill.
---

Planted.
`;
}

describe("findContributorSkillProblems", () => {
  it("finds nothing in this repository", () => {
    expect(findContributorSkillProblems(REPO)).toEqual([]);
  });

  it("finds nothing in an unmodified copy (the copy is a fair stand-in)", () => {
    expect(findContributorSkillProblems(copyOfRepo())).toEqual([]);
  });

  it("ignores dotfiles such as .DS_Store", () => {
    const root = copyOfRepo();
    plant(root, ".claude/skills/.DS_Store", "");
    expect(findContributorSkillProblems(root)).toEqual([]);
  });

  it("names a plain skill beside the contributor plugin, which would load unprefixed", () => {
    const root = copyOfRepo();
    plant(root, ".claude/skills/debug-the-bridge/SKILL.md", skill("debug-the-bridge"));
    expect(findContributorSkillProblems(root)).toEqual([
      ".claude/skills/debug-the-bridge: would load as a plain, unprefixed skill; contributor skills go in .claude/skills/vox-dev/skills/",
    ]);
  });

  it("names a contributor skill moved back out of the plugin", () => {
    const root = copyOfRepo();
    renameSync(join(root, ".claude/skills/vox-dev/skills/release"), join(root, ".claude/skills/release"));
    expect(findContributorSkillProblems(root)).toEqual([
      ".claude/skills/release: would load as a plain, unprefixed skill; contributor skills go in .claude/skills/vox-dev/skills/",
    ]);
  });

  it("names a SKILL.md at the plugin's root", () => {
    const root = copyOfRepo();
    plant(root, ".claude/skills/vox-dev/SKILL.md", skill("vox-dev"));
    expect(findContributorSkillProblems(root)).toEqual([
      ".claude/skills/vox-dev/SKILL.md: a SKILL.md at the plugin's root loads as a plain skill where plugins are blocked; put skills under skills/<name>/",
    ]);
  });

  it("names a manifest whose name is not vox-dev", () => {
    const root = copyOfRepo();
    plant(root, ".claude/skills/vox-dev/.claude-plugin/plugin.json", JSON.stringify({ name: "vox-tools" }));
    expect(findContributorSkillProblems(root)).toEqual([
      '.claude/skills/vox-dev/.claude-plugin/plugin.json: name is "vox-tools", must be "vox-dev" (the namespace every reference uses)',
    ]);
  });

  it("names a manifest that is not JSON", () => {
    const root = copyOfRepo();
    plant(root, ".claude/skills/vox-dev/.claude-plugin/plugin.json", "{ name: vox-dev");
    const problems = findContributorSkillProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^\.claude\/skills\/vox-dev\/\.claude-plugin\/plugin\.json: /);
  });

  it("names a missing contributor plugin", () => {
    const root = copyOfRepo();
    rmSync(join(root, ".claude/skills/vox-dev"), { recursive: true });
    expect(findContributorSkillProblems(root)).toEqual([".claude/skills/vox-dev/ is missing (the contributor plugin)"]);
  });

  it("names a user skill copied into the contributor plugin", () => {
    const root = copyOfRepo();
    cpSync(join(root, "agent-plugins/vox/skills/voice-etiquette"), join(root, ".claude/skills/vox-dev/skills/voice-etiquette"), {
      recursive: true,
    });
    expect(findContributorSkillProblems(root)).toEqual([
      '.claude/skills/vox-dev/skills: "voice-etiquette" is a skill of the user plugin (agent-plugins/vox); user skills never live in the contributor plugin',
    ]);
  });

  it("names a contributor skill whose frontmatter name is a user skill's", () => {
    const root = copyOfRepo();
    plant(root, ".claude/skills/vox-dev/skills/etiquette/SKILL.md", skill("voice-etiquette"));
    expect(findContributorSkillProblems(root)).toEqual([
      '.claude/skills/vox-dev/skills: "voice-etiquette" is a skill of the user plugin (agent-plugins/vox); user skills never live in the contributor plugin',
    ]);
  });
});

describe("node scripts/check-contributor-skills.ts", () => {
  it("exits 0 on this repository", () => {
    const result = spawnSync(process.execPath, [SCRIPT, REPO], { encoding: "utf8" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("exits 1 and lists the problem on a drifted copy", () => {
    const root = copyOfRepo();
    plant(root, ".claude/skills/debug-the-bridge/SKILL.md", skill("debug-the-bridge"));
    const result = spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("- .claude/skills/debug-the-bridge: would load as a plain, unprefixed skill");
  });
});
