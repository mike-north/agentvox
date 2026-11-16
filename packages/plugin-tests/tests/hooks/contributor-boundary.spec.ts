/**
 * The user plugin never carries contributor tooling: its `skills/` holds only user skills, none of
 * them shares a name with a skill of the contributor plugin (`.claude/skills/vox-dev/`), and the
 * marketplace users install from never lists the contributor plugin or a source under `.claude/`.
 * No file the plugin ships (skill, command, hook script, README) mentions the contributor plugin's
 * namespace, since an install does not have it.
 *
 * `scripts/validate.mjs` (the check behind `pnpm check`) is the guard; each case plants one drift in
 * a throwaway copy of the repo's plugin, marketplace and contributor plugin and expects it refused.
 * The other direction (the contributor plugin holds no user skill) is `scripts/check-contributor-skills.ts`.
 *
 * @see https://code.claude.com/docs/en/plugins/marketplace-reference (marketplace `plugins[].source`)
 * @see https://code.claude.com/docs/en/plugins/loading (skills-directory plugins under `.claude/skills/`)
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const md = String.raw;

const installedPlugin = process.env["VOX_PLUGIN_SOURCE"] ?? "";
const repoRoot = resolve(installedPlugin, "..", "..");
const VALIDATOR = join(repoRoot, "packages", "plugin-tests", "scripts", "validate.mjs");

describe("the user plugin holds no contributor tooling", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A throwaway repo skeleton: the installed plugin, the user marketplace and the contributor plugin. */
  function copyOfRepo(): { plugin: string; root: string } {
    const root = mkdtempSync(join(tmpdir(), "vox-boundary-"));
    dirs.push(root);
    const plugin = join(root, "agent-plugins", "agentvox");
    cpSync(installedPlugin, plugin, { recursive: true, filter: (src) => !src.includes("node_modules") });
    cpSync(join(repoRoot, ".claude-plugin"), join(root, ".claude-plugin"), { recursive: true });
    cpSync(join(repoRoot, ".claude", "skills"), join(root, ".claude", "skills"), { recursive: true });
    return { plugin, root };
  }

  function plant(root: string, relativePath: string, text: string) {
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

  function editMarketplace(root: string, edit: (plugins: unknown[]) => unknown[]) {
    const path = join(root, ".claude-plugin", "marketplace.json");
    const marketplace = JSON.parse(readFileSync(path, "utf8")) as { plugins: unknown[] };
    marketplace.plugins = edit(marketplace.plugins);
    writeFileSync(path, JSON.stringify(marketplace, null, 2));
  }

  function validate(plugin: string) {
    return spawnSync(process.execPath, [VALIDATOR, plugin], { encoding: "utf8" });
  }

  it("passes on the shipped plugin beside the contributor plugin", () => {
    const { plugin } = copyOfRepo();
    const result = validate(plugin);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("rejects a contributor skill copied into the user plugin", () => {
    const { plugin, root } = copyOfRepo();
    cpSync(join(root, ".claude", "skills", "vox-dev", "skills", "release"), join(plugin, "skills", "release"), {
      recursive: true,
    });
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("skills/release: not a user skill");
  });

  it("rejects any skill the user plugin does not ship on purpose", () => {
    const { plugin } = copyOfRepo();
    plant(plugin, "skills/debug-the-bridge/SKILL.md", skill("debug-the-bridge"));
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("skills/debug-the-bridge: not a user skill");
  });

  it("rejects a contributor skill directory that shares a user skill's name", () => {
    const { plugin, root } = copyOfRepo();
    plant(root, ".claude/skills/vox-dev/skills/voice-etiquette/SKILL.md", skill("voice-etiquette"));
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('"voice-etiquette" is also a contributor skill');
  });

  it("rejects a contributor skill whose frontmatter name is a user skill's", () => {
    const { plugin, root } = copyOfRepo();
    plant(root, ".claude/skills/vox-dev/skills/etiquette/SKILL.md", skill("voice-etiquette"));
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('"voice-etiquette" is also a contributor skill');
  });

  it("rejects a contributor skill reference planted in a user skill", () => {
    const { plugin } = copyOfRepo();
    const path = join(plugin, "skills", "voice-etiquette", "SKILL.md");
    writeFileSync(path, `${readFileSync(path, "utf8")}\nTo ship, run vox-dev:release.\n`);
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/skills\/voice-etiquette\/SKILL\.md:\d+: mentions the contributor plugin "vox-dev"/);
  });

  it("rejects a contributor skill reference planted in a hook script", () => {
    const { plugin } = copyOfRepo();
    const path = join(plugin, "scripts", "bridge-hook.sh");
    writeFileSync(path, `${readFileSync(path, "utf8")}\n# see vox-dev:release\n`);
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/scripts\/bridge-hook\.sh:\d+: mentions the contributor plugin "vox-dev"/);
  });

  it("takes the namespace it refuses from the contributor plugin's own manifest", () => {
    const { plugin, root } = copyOfRepo();
    const manifestPath = join(root, ".claude", "skills", "vox-dev", ".claude-plugin", "plugin.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, name: "renamed-dev" }));
    const path = join(plugin, "skills", "voice-etiquette", "SKILL.md");
    writeFileSync(path, `${readFileSync(path, "utf8")}\nTo ship, run renamed-dev:release.\n`);
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/SKILL\.md:\d+: mentions the contributor plugin "renamed-dev"/);
  });

  it("rejects a marketplace that lists the contributor plugin", () => {
    const { plugin, root } = copyOfRepo();
    editMarketplace(root, (plugins) => [...plugins, { name: "vox-dev", source: "./tools/vox-dev" }]);
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("lists vox-dev, the contributor plugin");
  });

  it("rejects a marketplace source under .claude/", () => {
    const { plugin, root } = copyOfRepo();
    editMarketplace(root, (plugins) => [...plugins, { name: "dev-tools", source: "./.claude/skills/vox-dev" }]);
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("dev-tools has a source under .claude/");
  });
});
