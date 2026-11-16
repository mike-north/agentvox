/**
 * Tests for keeping an agent plugin's version equal across package.json, the Claude Code plugin
 * manifest, and the aipm plugin config.
 *
 * @see https://code.claude.com/docs/en/plugins-reference#plugin-manifest-schema
 * @see https://github.com/ai-plugin-marketplace/tools/blob/main/docs/guides/embedded-marketplace.md
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { syncPluginVersions, syncVersionText, VERSION_TARGETS } from "./sync-plugin-versions.ts";

const ts = String.raw;
const json = String.raw;

const SCRIPT = resolve(import.meta.dirname, "sync-plugin-versions.ts");

function targetPattern(path: string): RegExp {
  const target = VERSION_TARGETS.find((t) => t.path === path);
  if (target === undefined) throw new Error(`no version target for ${path}`);
  return target.pattern;
}

const PLUGIN_JSON = ".claude-plugin/plugin.json";
const AIPM_CONFIG = "aipm.config.ts";

function pluginJson(version: string): string {
  return json`{
  "name": "vox",
  "version": "${version}",
  "description": "Voice front door",
  "author": {
    "name": "Mike North"
  }
}
`;
}

function aipmConfig(version: string): string {
  return ts`import { defineConfig } from "@ai-plugin-marketplace/core";

/**
 * version is the plugin's release version and must match package.json.
 */
export default defineConfig({
  version: "${version}",
  targets: ["claude"],
});
`;
}

describe("syncVersionText", () => {
  it("rewrites only the version in plugin.json, keeping formatting byte-for-byte", () => {
    const result = syncVersionText(pluginJson("0.1.0"), targetPattern(PLUGIN_JSON), "0.2.0");
    expect(result).toEqual({ ok: true, current: "0.1.0", text: pluginJson("0.2.0") });
  });

  it("rewrites only the version property in aipm.config.ts, not the doc comment", () => {
    const result = syncVersionText(aipmConfig("0.1.0"), targetPattern(AIPM_CONFIG), "0.2.0");
    expect(result).toEqual({ ok: true, current: "0.1.0", text: aipmConfig("0.2.0") });
  });

  it("refuses a file with no version declaration", () => {
    const result = syncVersionText('{ "name": "vox" }\n', targetPattern(PLUGIN_JSON), "0.2.0");
    expect(result).toEqual({
      ok: false,
      reason: "expected exactly one version declaration, found 0",
    });
  });

  it("refuses a file with more than one version declaration rather than guess", () => {
    const text = '{ "version": "0.1.0", "engines": { "version": "1.0.0" } }\n';
    expect(syncVersionText(text, targetPattern(PLUGIN_JSON), "0.2.0")).toEqual({
      ok: false,
      reason: "expected exactly one version declaration, found 2",
    });
  });
});

interface PluginFixture {
  readonly packageVersion?: string;
  readonly pluginJsonVersion?: string;
  readonly aipmVersion?: string;
  readonly omit?: readonly string[];
}

/** Builds `<root>/agent-plugins/agentvox` with the version-bearing files. */
async function makeRepo(plugin: PluginFixture = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "plugin-versions-"));
  const dir = join(root, "agent-plugins", "agentvox");
  await mkdir(join(dir, ".claude-plugin"), { recursive: true });
  await mkdir(join(dir, ".plugin"), { recursive: true });
  await mkdir(join(dir, ".codex-plugin"), { recursive: true });
  const files: Record<string, string> = {
    "package.json": JSON.stringify({
      name: "@agtvox/plugin",
      private: true,
      version: plugin.packageVersion ?? "0.1.0",
    }),
    [PLUGIN_JSON]: pluginJson(plugin.pluginJsonVersion ?? "0.1.0"),
    [".plugin/plugin.json"]: pluginJson("0.1.0"),
    [".codex-plugin/plugin.json"]: pluginJson("0.1.0"),
    [AIPM_CONFIG]: aipmConfig(plugin.aipmVersion ?? "0.1.0"),
  };
  for (const [path, contents] of Object.entries(files)) {
    if (!(plugin.omit ?? []).includes(path)) await writeFile(join(dir, path), contents);
  }
  // Build output and package-less folders are not versioned plugins.
  await mkdir(join(root, "agent-plugins", "dist"));
  await mkdir(join(root, "agent-plugins", "no-manifest"));
  return root;
}

function read(root: string, path: string): Promise<string> {
  return readFile(join(root, "agent-plugins", "agentvox", path), "utf8");
}

describe("syncPluginVersions", () => {
  it("reports nothing when all version declarations agree", async () => {
    const root = await makeRepo();
    expect(await syncPluginVersions(root, { check: true })).toEqual({
      outOfSync: [],
      problems: [],
    });
  });

  it("copies a bumped package.json version into the plugin manifests and aipm.config.ts", async () => {
    const root = await makeRepo({ packageVersion: "0.2.0" });
    const report = await syncPluginVersions(root, { check: false });
    expect(report).toEqual({
      outOfSync: [
        { file: `agent-plugins/agentvox/${PLUGIN_JSON}`, from: "0.1.0", to: "0.2.0" },
        { file: `agent-plugins/agentvox/${AIPM_CONFIG}`, from: "0.1.0", to: "0.2.0" },
        { file: "agent-plugins/agentvox/.plugin/plugin.json", from: "0.1.0", to: "0.2.0" },
        { file: "agent-plugins/agentvox/.codex-plugin/plugin.json", from: "0.1.0", to: "0.2.0" },
      ],
      problems: [],
    });
    expect(await read(root, PLUGIN_JSON)).toBe(pluginJson("0.2.0"));
    expect(await read(root, AIPM_CONFIG)).toBe(aipmConfig("0.2.0"));
    expect(await read(root, ".plugin/plugin.json")).toBe(pluginJson("0.2.0"));
    expect(await read(root, ".codex-plugin/plugin.json")).toBe(pluginJson("0.2.0"));
  });

  it("in check mode reports a hand-edited mismatch without writing", async () => {
    const root = await makeRepo({ aipmVersion: "0.3.0" });
    const report = await syncPluginVersions(root, { check: true });
    expect(report.outOfSync).toEqual([
      { file: `agent-plugins/agentvox/${AIPM_CONFIG}`, from: "0.3.0", to: "0.1.0" },
    ]);
    expect(await read(root, AIPM_CONFIG)).toBe(aipmConfig("0.3.0"));
  });

  it("reports a missing manifest as a problem", async () => {
    const root = await makeRepo({ omit: [PLUGIN_JSON] });
    expect((await syncPluginVersions(root, { check: true })).problems).toEqual([
      { file: `agent-plugins/agentvox/${PLUGIN_JSON}`, message: "is missing" },
    ]);
  });

  it("reports a package.json without a version as a problem", async () => {
    const root = await makeRepo({ packageVersion: "" });
    expect((await syncPluginVersions(root, { check: true })).problems).toEqual([
      { file: "agent-plugins/agentvox/package.json", message: "has no string version" },
    ]);
  });

  it("does nothing in a repo without a plugins folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "plugin-versions-"));
    expect(await syncPluginVersions(root, { check: true })).toEqual({
      outOfSync: [],
      problems: [],
    });
  });
});

function run(args: readonly string[]): { code: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("node scripts/sync-plugin-versions.ts", () => {
  it("--check exits 1 and says how to fix an out-of-sync plugin", async () => {
    const root = await makeRepo({ pluginJsonVersion: "0.0.9" });
    const result = run(["--check", root]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `agent-plugins/agentvox/${PLUGIN_JSON}: version 0.0.9 does not match package.json 0.1.0`,
    );
    expect(result.stderr).toContain("node scripts/sync-plugin-versions.ts");
  });

  it("syncs, then a following --check passes", async () => {
    const root = await makeRepo({ packageVersion: "0.4.0" });
    expect(run([root]).code).toBe(0);
    const check = run(["--check", root]);
    expect(check.code).toBe(0);
    expect(check.stdout).toContain("Plugin versions are in sync.");
  });
});
