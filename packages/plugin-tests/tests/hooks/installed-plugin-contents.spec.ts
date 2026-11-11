/**
 * What a marketplace install copies to a user's machine is only user-facing material: the plugin
 * directory holds no contributor skill, test or spec file, vitest config or testing fake, and every
 * contributor skill that does load in this repo says so in its description.
 *
 * `scripts/validate.mjs` (the check behind `pnpm check`) is the guard; each case plants one kind of
 * stray file in a throwaway copy of the installed plugin and expects it refused.
 *
 * @see https://code.claude.com/docs/en/plugin-marketplaces (an install copies the plugin directory)
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const installedPlugin = process.env["VOX_PLUGIN_SOURCE"] ?? "";
const repoRoot = resolve(installedPlugin, "..", "..");
const VALIDATOR = join(repoRoot, "packages", "plugin-tests", "scripts", "validate.mjs");

describe("the installed plugin directory holds only user-facing material", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A throwaway repo skeleton with the installed plugin, the user marketplace and contributor skills. */
  function copyOfRepo(): { plugin: string; root: string } {
    const root = mkdtempSync(join(tmpdir(), "vox-installed-"));
    dirs.push(root);
    const plugin = join(root, "agent-plugins", "vox");
    cpSync(installedPlugin, plugin, { recursive: true, filter: (src) => !src.includes("node_modules") });
    cpSync(join(repoRoot, ".claude-plugin"), join(root, ".claude-plugin"), { recursive: true });
    cpSync(join(repoRoot, ".claude", "skills"), join(root, ".claude", "skills"), { recursive: true });
    return { plugin, root };
  }

  function plant(plugin: string, relativePath: string, text = "// stray\n") {
    const path = join(plugin, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }

  function validate(plugin: string) {
    return spawnSync(process.execPath, [VALIDATOR, plugin], { encoding: "utf8" });
  }

  it("passes on the shipped plugin and the repo's contributor skills", () => {
    const { plugin } = copyOfRepo();
    const result = validate(plugin);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it.each([
    ["a unit test", "hooks/new-feature.test.ts", "a test or spec file", "hooks/new-feature.test.ts"],
    ["an engine test", "hooks/band-extra.test.tsx", "a test or spec file", "hooks/band-extra.test.tsx"],
    ["a contract spec", "hooks/extra.spec.ts", "a test or spec file", "hooks/extra.spec.ts"],
    ["a spec beside a script", "scripts/extra.spec.ts", "a test or spec file", "scripts/extra.spec.ts"],
    ["a vitest config", "vitest.config.ts", "a vitest config", "vitest.config.ts"],
    ["a testing fake", "hooks/testing/fake-bridge.ts", "testing fakes and fixtures", "hooks/testing/"],
    ["a fixtures directory", "fixtures/state.json", "testing fakes and fixtures", "fixtures/"],
    ["a tests directory", "tests/band.ts", "tests, testing fakes and fixtures", "tests/"],
    ["a test directory", "test/band.ts", "tests, testing fakes and fixtures", "test/"],
    ["an e2e directory", "e2e/call.ts", "tests, testing fakes and fixtures", "e2e/"],
    ["a snapshots directory", "hooks/__snapshots__/band.txt", "tests, testing fakes and fixtures", "hooks/__snapshots__/"],
    ["a snapshot file", "hooks/band.snap", "a snapshot", "hooks/band.snap"],
    ["a __fixtures__ directory", "hooks/__fixtures__/state.json", "tests, testing fakes and fixtures", "hooks/__fixtures__/"],
    ["a tsconfig", "tsconfig.json", "a tsconfig", "tsconfig.json"],
    ["a variant tsconfig", "tsconfig.build.json", "a tsconfig", "tsconfig.build.json"],
    ["an eslint flat config", "eslint.config.js", "an eslint config", "eslint.config.js"],
    ["a legacy eslint config", ".eslintrc.json", "an eslint config", ".eslintrc.json"],
    ["a jest config", "jest.config.js", "a jest config", "jest.config.js"],
    ["a vitest setup file", "vitest.setup.ts", "a vitest config", "vitest.setup.ts"],
    ["the plugin validator", "scripts/validate.mjs", "the plugin validator", "scripts/validate.mjs"],
    ["a shell test", "scripts/bridge-hook.test.sh", "a shell test", "scripts/bridge-hook.test.sh"],
  ])("refuses %s in the plugin directory", (_kind, relativePath, message, locator) => {
    const { plugin } = copyOfRepo();
    plant(plugin, relativePath);
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(locator);
    expect(result.stderr).toContain(message);
  });

  it.each(["release", "add-changeset", "run-agentvox-locally", "preview-companion-page"])(
    "refuses the contributor skill %s inside the plugin",
    (name) => {
      const { plugin, root } = copyOfRepo();
      cpSync(join(root, ".claude", "skills", name), join(plugin, "skills", name), { recursive: true });
      const result = validate(plugin);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`skills/${name}: not a user-facing skill`);
    },
  );

  it("refuses a contributor skill whose description does not say it is contributor tooling", () => {
    const { plugin, root } = copyOfRepo();
    const path = join(root, ".claude", "skills", "release", "SKILL.md");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace("Contributor tooling for this repo, not part of the Agent Vox product. ", ""),
    );
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('.claude/skills/release: description must open with "Contributor tooling for this repo"');
  });

  it("refuses a user-facing skill placed among the contributor skills", () => {
    const { plugin, root } = copyOfRepo();
    cpSync(join(plugin, "skills", "voice-etiquette"), join(root, ".claude", "skills", "voice-etiquette"), {
      recursive: true,
    });
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(".claude/skills/voice-etiquette: a user-facing skill belongs in the vox plugin");
  });
});
