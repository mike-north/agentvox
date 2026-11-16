/**
 * What a marketplace install copies to a user's machine holds no development material: the plugin
 * directory has no test or spec file, test directory, snapshot, fixture, testing fake or
 * development config.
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

  /** A throwaway repo skeleton with the installed plugin and the user marketplace. */
  function copyOfRepo(): { plugin: string; root: string } {
    const root = mkdtempSync(join(tmpdir(), "vox-installed-"));
    dirs.push(root);
    const plugin = join(root, "agent-plugins", "agentvox");
    cpSync(installedPlugin, plugin, { recursive: true, filter: (src) => !src.includes("node_modules") });
    cpSync(join(repoRoot, ".claude-plugin"), join(root, ".claude-plugin"), { recursive: true });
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

  it("passes on the shipped plugin", () => {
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

  it("requires the user phone-link command file", () => {
    const { plugin } = copyOfRepo();
    rmSync(join(plugin, "commands", "link.md"));
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("commands/link.md is missing");
  });

  it.each([
    ["model invocation intent", (text: string) => text.replace("disable-model-invocation: true", "disable-model-invocation: false"), "disable-model-invocation"],
    ["tool grants", (text: string) => text.replace("description:", "allowed-tools: Bash\ndescription:"), "must run nothing"],
    ["dynamic shell context", (text: string) => `${text}\n!\`vox link\`\n`, "must run nothing"],
  ] as const)("refuses phone-link file content that changes %s", (_label, edit, message) => {
    const { plugin } = copyOfRepo();
    const path = join(plugin, "commands", "link.md");
    writeFileSync(path, edit(readFileSync(path, "utf8")));
    const result = validate(plugin);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });
});
