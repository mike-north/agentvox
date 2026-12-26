/**
 * Tests the 0.x release guard and verifies that versioning rejects a major bump before writing.
 *
 * Expected outcomes follow semver's 0.x rule and the Changesets file format and config: a
 * changeset's YAML frontmatter maps package names to one of `major | minor | patch | none`,
 * Changesets turns a `major` bump of a 0.x package into 1.0.0, and private packages are versioned
 * only when `privatePackages.version` is true.
 *
 * @see https://semver.org/#spec-item-4
 * @see https://github.com/changesets/changesets/blob/main/docs/adding-a-changeset.md
 * @see https://github.com/changesets/changesets/blob/main/docs/config-file-options.md
 */
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkZeroMajor,
  findZeroMajorViolations,
  formatViolations,
  type PendingChangeset,
  type WorkspacePackage,
} from "./check-zero-major.ts";

const md = String.raw;
const yaml = String.raw;

const SCRIPT = resolve(import.meta.dirname, "check-zero-major.ts");

function pkg(
  overrides: Partial<WorkspacePackage> & Pick<WorkspacePackage, "name">,
): WorkspacePackage {
  return {
    version: "0.1.0",
    released: true,
    relativeDir: `packages/${overrides.name}`,
    ...overrides,
  };
}

function changeset(file: string, releases: Record<string, string>): PendingChangeset {
  return { file, releases: Object.entries(releases).map(([name, type]) => ({ name, type })) };
}

describe("findZeroMajorViolations", () => {
  const server = pkg({ name: "agentvox" });
  const unreleased = pkg({ name: "internal-tool", released: false });

  it("passes a clean 0.x workspace with no pending changesets", () => {
    expect(findZeroMajorViolations([server, unreleased], [])).toEqual([]);
  });

  it("passes minor, patch, and none bumps of a 0.x package", () => {
    const pending = [
      changeset(".changeset/a.md", { agentvox: "minor" }),
      changeset(".changeset/b.md", { agentvox: "patch" }),
      changeset(".changeset/c.md", { agentvox: "none" }),
      changeset(".changeset/empty.md", {}),
    ];
    expect(findZeroMajorViolations([server], pending)).toEqual([]);
  });

  it("fails a major changeset for a released package", () => {
    const pending = [changeset(".changeset/big.md", { agentvox: "major" })];
    expect(findZeroMajorViolations([server], pending)).toEqual([
      { kind: "major-changeset", pkg: "agentvox", file: ".changeset/big.md" },
    ]);
  });

  it("fails only the major entry of a changeset that bumps several packages", () => {
    const plugin = pkg({ name: "@agtvox/plugin" });
    const pending = [
      changeset(".changeset/mixed.md", { agentvox: "patch", "@agtvox/plugin": "major" }),
    ];
    expect(findZeroMajorViolations([server, plugin], pending)).toEqual([
      { kind: "major-changeset", pkg: "@agtvox/plugin", file: ".changeset/mixed.md" },
    ]);
  });

  it.each(["1.0.0", "1.0.0-beta.0", "2.3.4", "10.0.0"])(
    "fails a released package at version %s",
    (version) => {
      expect(findZeroMajorViolations([pkg({ name: "agentvox", version })], [])).toEqual([
        { kind: "version-at-or-above-1", pkg: "agentvox", version, dir: "packages/agentvox" },
      ]);
    },
  );

  it.each(["0.0.0", "0.99.99", "0.1.0-rc.1", "0.1.0+build.5"])(
    "passes a released package at version %s",
    (version) => {
      expect(findZeroMajorViolations([pkg({ name: "agentvox", version })], [])).toEqual([]);
    },
  );

  it.each(["latest", "1.0", "01.0.0", "v0.1.0"])(
    "fails a released package with invalid version %j",
    (version) => {
      expect(findZeroMajorViolations([pkg({ name: "agentvox", version })], [])).toEqual([
        { kind: "invalid-version", pkg: "agentvox", version, dir: "packages/agentvox" },
      ]);
    },
  );

  it("ignores unreleased packages: their versions and major bumps never ship", () => {
    const unreleasedAtThree = pkg({ name: "internal-tool", released: false, version: "3.0.0" });
    const pending = [changeset(".changeset/tool.md", { "internal-tool": "major" })];
    expect(findZeroMajorViolations([server, unreleasedAtThree], pending)).toEqual([]);
  });

  it("ignores bumps naming packages outside the workspace (Changesets rejects those itself)", () => {
    const pending = [changeset(".changeset/ghost.md", { "not-in-workspace": "major" })];
    expect(findZeroMajorViolations([server], pending)).toEqual([]);
  });

  it("fails an unparseable changeset, since its bump types cannot be verified", () => {
    const pending: PendingChangeset[] = [
      { file: ".changeset/broken.md", parseError: "could not parse changeset" },
    ];
    expect(findZeroMajorViolations([server], pending)).toEqual([
      {
        kind: "unparseable-changeset",
        file: ".changeset/broken.md",
        reason: "could not parse changeset",
      },
    ]);
  });
});

describe("formatViolations", () => {
  it("names the offending file and tells the contributor to use minor while on 0.x", () => {
    const report = formatViolations([
      { kind: "major-changeset", pkg: "agentvox", file: ".changeset/big.md" },
    ]);
    expect(report).toContain('.changeset/big.md requests a "major" bump of agentvox');
    expect(report).toContain('release breaking changes as a "minor" bump');
  });

  it("reports only the first line of a multi-line parse error", () => {
    const report = formatViolations([
      {
        kind: "unparseable-changeset",
        file: ".changeset/x.md",
        reason: "missing frontmatter\nExample: ...",
      },
    ]);
    expect(report).toContain(".changeset/x.md could not be parsed");
    expect(report).toContain("missing frontmatter");
    expect(report).not.toContain("Example: ...");
  });
});

// --- Integration: real workspace discovery, config and changeset parsing on a temp directory --

interface FixtureOptions {
  readonly serverVersion?: string;
  readonly pluginVersion?: string;
  readonly changesets?: Record<string, string>;
  /** Contents of .changeset/config.json; `undefined` writes the repo's own release scope. */
  readonly config?: string;
  readonly withChangesetDir?: boolean;
}

/** The release scope this repo uses: private packages (the agent plugin) are versioned. */
const VERSION_PRIVATE_PACKAGES = JSON.stringify({ privatePackages: { version: true, tag: false } });

/**
 * Builds a pnpm workspace shaped like this repo: a private root, the public `agentvox` package
 * under packages/, and the private `@agtvox/plugin` package under agent-plugins/.
 */
async function makeWorkspace(options: FixtureOptions = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "zero-major-"));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "fixture-root", private: true, version: "0.0.0" }),
  );
  await writeFile(
    join(root, "pnpm-workspace.yaml"),
    yaml`packages:
  - packages/*
  - agent-plugins/*
`,
  );
  const manifests = {
    "packages/server": { name: "agentvox", version: options.serverVersion ?? "0.1.0" },
    "agent-plugins/agentvox": {
      name: "@agtvox/plugin",
      private: true,
      version: options.pluginVersion ?? "0.1.0",
    },
  };
  for (const [dir, manifest] of Object.entries(manifests)) {
    await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, dir, "package.json"), JSON.stringify(manifest));
  }
  if (options.withChangesetDir ?? true) {
    await mkdir(join(root, ".changeset"));
    await writeFile(join(root, ".changeset", "README.md"), "# Changesets\n\nNot a changeset.\n");
    await writeFile(
      join(root, ".changeset", "config.json"),
      options.config ?? VERSION_PRIVATE_PACKAGES,
    );
    for (const [name, contents] of Object.entries(options.changesets ?? {})) {
      await writeFile(join(root, ".changeset", name), contents);
    }
  }
  return root;
}

const minorChangeset = md`
---

"agentvox": minor
---

A breaking change, released as minor while on 0.x.
`;

const majorChangeset = md`
---

"agentvox": major
---

This would publish 1.0.0.
`;

const pluginMajorChangeset = md`
---

"@agtvox/plugin": major
---

This would take the plugin to 1.0.0.
`;

describe("checkZeroMajor (workspace on disk)", () => {
  it("passes a clean workspace with a minor changeset", async () => {
    const root = await makeWorkspace({ changesets: { "ok.md": minorChangeset } });
    expect(await checkZeroMajor(root)).toEqual([]);
  });

  it("passes when there is no .changeset folder at all", async () => {
    const root = await makeWorkspace({ withChangesetDir: false });
    expect(await checkZeroMajor(root)).toEqual([]);
  });

  it("fails a major changeset for the public package", async () => {
    const root = await makeWorkspace({ changesets: { "big.md": majorChangeset } });
    expect(await checkZeroMajor(root)).toEqual([
      { kind: "major-changeset", pkg: "agentvox", file: ".changeset/big.md" },
    ]);
  });

  it("fails the public package already at 1.0.0", async () => {
    const root = await makeWorkspace({ serverVersion: "1.0.0" });
    expect(await checkZeroMajor(root)).toEqual([
      { kind: "version-at-or-above-1", pkg: "agentvox", version: "1.0.0", dir: "packages/server" },
    ]);
  });

  it("covers the private plugin when Changesets versions private packages", async () => {
    const root = await makeWorkspace({
      pluginVersion: "1.0.0",
      changesets: { "plugin.md": pluginMajorChangeset },
    });
    expect(await checkZeroMajor(root)).toEqual([
      {
        kind: "version-at-or-above-1",
        pkg: "@agtvox/plugin",
        version: "1.0.0",
        dir: "agent-plugins/agentvox",
      },
      { kind: "major-changeset", pkg: "@agtvox/plugin", file: ".changeset/plugin.md" },
    ]);
  });

  it("ignores a private package Changesets does not version (the default config)", async () => {
    const root = await makeWorkspace({
      config: "{}",
      pluginVersion: "2.0.0",
      changesets: { "plugin.md": pluginMajorChangeset },
    });
    expect(await checkZeroMajor(root)).toEqual([]);
  });

  it("ignores a package listed in the config's ignore list", async () => {
    const root = await makeWorkspace({
      config: JSON.stringify({ ignore: ["agentvox"] }),
      serverVersion: "1.0.0",
    });
    expect(await checkZeroMajor(root)).toEqual([]);
  });

  it.each([
    ["invalid JSON", "{ not json"],
    ["an invalid option value", JSON.stringify({ access: "everyone" })],
  ])("fails a Changesets config with %s", async (_label, config) => {
    const violations = await checkZeroMajor(await makeWorkspace({ config }));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ kind: "invalid-config" });
  });

  it.each([
    ["no frontmatter", "Just a summary with no frontmatter.\n"],
    ["empty file", ""],
    [
      "invalid YAML",
      md`
---

"agentvox": [minor
---

Broken.
      `,
    ],
    [
      "unknown bump type",
      md`
---

"agentvox": huge
---

Broken.
      `,
    ],
    [
      "frontmatter that is a list",
      md`
---

- agentvox

---

Broken.
      `,
    ],
  ])("reports a changeset with %s as unparseable instead of crashing", async (_label, contents) => {
    const root = await makeWorkspace({ changesets: { "broken.md": contents } });
    const violations = await checkZeroMajor(root);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      kind: "unparseable-changeset",
      file: ".changeset/broken.md",
    });
  });
});

// --- UAT: the guard as CI runs it, `node scripts/check-zero-major.ts <root>` -----------------

/** Runs the guard as a subprocess, exactly as CI does, and captures what a contributor would see. */
function runGuard(root: string): { code: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("node scripts/check-zero-major.ts", () => {
  it("exits 0 with a pass message on a clean workspace", async () => {
    const result = runGuard(await makeWorkspace({ changesets: { "ok.md": minorChangeset } }));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("0.x release guard passed");
  });

  it("exits 1 and explains how to fix a major changeset", async () => {
    const result = runGuard(await makeWorkspace({ changesets: { "big.md": majorChangeset } }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('.changeset/big.md requests a "major" bump of agentvox');
    expect(result.stderr).toContain('use "minor" instead of "major"');
  });
});

describe("pnpm version-packages", () => {
  it("rejects a plugin major changeset before writing 1.0 release files", async () => {
    const root = await makeWorkspace({ changesets: { "plugin.md": pluginMajorChangeset } });
    const repo = resolve(import.meta.dirname, "..");

    // Use the real entry point and installed tools, with a local changelog and disposable files.
    await copyFile(join(repo, "package.json"), join(root, "package.json"));
    await symlink(join(repo, "node_modules"), join(root, "node_modules"), "junction");
    await mkdir(join(root, "scripts"));
    for (const file of ["check-zero-major.ts", "sync-plugin-versions.ts"]) {
      await copyFile(join(import.meta.dirname, file), join(root, "scripts", file));
    }
    // The scripts import the server's shared error-message helper by relative path.
    const helper = "packages/server/src/util/error-message.ts";
    await mkdir(join(root, dirname(helper)), { recursive: true });
    await copyFile(join(repo, helper), join(root, helper));

    const pluginDir = "agent-plugins/agentvox";
    const metadata = '{"version":"0.1.0"}\n';
    const pluginFiles = {
      ".claude-plugin/plugin.json": metadata,
      ".plugin/plugin.json": metadata,
      ".codex-plugin/plugin.json": metadata,
      "aipm.config.ts": 'export default { version: "0.1.0" };\n',
      "CHANGELOG.md": "# @agtvox/plugin\n\n## 0.1.0\n\nInitial release.\n",
    };
    for (const [file, contents] of Object.entries(pluginFiles)) {
      const path = join(root, pluginDir, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents);
    }
    const protectedFiles = [
      "package.json",
      "packages/server/package.json",
      join(pluginDir, "package.json"),
      ...Object.keys(pluginFiles).map((file) => join(pluginDir, file)),
      ".changeset/plugin.md",
    ];
    const before = await Promise.all(protectedFiles.map((file) => readFile(join(root, file))));

    const result = spawnSync("pnpm", ["version-packages"], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
    });
    if (result.error) {
      throw result.error;
    }
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain('.changeset/plugin.md requests a "major" bump of @agtvox/plugin');
    const after = await Promise.all(protectedFiles.map((file) => readFile(join(root, file))));
    expect(after).toEqual(before);
  }, 35_000);
});
