/**
 * The `voice-etiquette` skill is guidance Claude loads when a message opens with
 * `[agentvox · request`; it is never something a user runs, so it must stay out of the `/` menu
 * while remaining loadable by the model.
 *
 * Two layers: the skill's own frontmatter, and `scripts/validate.mjs` (the check behind
 * `pnpm check`) run as a subprocess against a copy of the plugin whose skill has drifted.
 *
 * @see https://code.claude.com/docs/en/skills (frontmatter reference: `user-invocable`,
 *   `disable-model-invocation`)
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/** The staged tree (plugin plus tests); the skill file is read from it like any plugin file. */
const pluginRoot = resolve(import.meta.dirname, "..");
/** The plugin exactly as users install it, which the validator is run against. */
const installedPlugin = process.env["VOX_PLUGIN_SOURCE"] ?? "";
const repoRoot = resolve(installedPlugin, "..", "..");
const VALIDATOR = resolve(repoRoot, "packages", "plugin-tests", "scripts", "validate.mjs");
const SKILL = join("skills", "voice-etiquette", "SKILL.md");

describe("voice-etiquette skill visibility", () => {
  it("is hidden from the / menu and still model-invocable", () => {
    const text = readFileSync(join(pluginRoot, SKILL), "utf8");
    const meta = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
    expect(meta).toMatch(/^user-invocable:\s*false\s*$/m);
    expect(meta).not.toMatch(/^disable-model-invocation:/m);
  });
});

describe("scripts/validate.mjs on a drifted skill", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** Copies the installed plugin, the user marketplace and the contributor skills into `root`. */
  function copyInstalledPlugin(root: string) {
    cpSync(installedPlugin, join(root, "agent-plugins", "vox"), {
      recursive: true,
      filter: (src) => !src.includes("node_modules"),
    });
    cpSync(join(repoRoot, ".claude-plugin"), join(root, ".claude-plugin"), { recursive: true });
    cpSync(join(repoRoot, ".claude", "skills"), join(root, ".claude", "skills"), { recursive: true });
  }

  function validate(copy: string) {
    return spawnSync(process.execPath, [VALIDATOR, copy], { encoding: "utf8" });
  }

  /** Runs the validator on a throwaway copy of the plugin whose SKILL.md frontmatter is edited. */
  function validateWith(edit: (frontmatterLines: string[]) => string[]) {
    const root = mkdtempSync(join(tmpdir(), "vox-validate-"));
    dirs.push(root);
    copyInstalledPlugin(root);
    const copy = join(root, "agent-plugins", "vox");
    const skillPath = join(copy, SKILL);
    const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(readFileSync(skillPath, "utf8"));
    if (!match) throw new Error("SKILL.md has no frontmatter");
    const [, meta = "", body = ""] = match;
    writeFileSync(skillPath, `---\n${edit(meta.split("\n")).join("\n")}\n---\n${body}`);
    return validate(copy);
  }

  it("passes on the shipped skill", () => {
    expect(validateWith((lines) => lines).status).toBe(0);
  });

  it("rejects a skill that would appear in the / menu (user-invocable line missing)", () => {
    const result = validateWith((lines) => lines.filter((l) => !l.startsWith("user-invocable")));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("user-invocable: false");
  });

  it("rejects a skill the model can no longer load (disable-model-invocation: true)", () => {
    const result = validateWith((lines) => [...lines, "disable-model-invocation: true"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("disable-model-invocation");
  });
});

describe("voice-etiquette one-topic-at-a-time rule", () => {
  it("has Claude count several questions, put one per reply and wait", () => {
    const text = readFileSync(join(pluginRoot, SKILL), "utf8").replace(/\s+/g, " ");
    expect(text).toMatch(/several questions or decisions.*say how many.*name them.*one to the user per reply/i);
    expect(text).toMatch(/first in that same reply/i);
    expect(text).toMatch(/wait for the answer before the next/i);
    expect(text).toMatch(/asks for\s+them all at once, give them all/i);
  });
});
