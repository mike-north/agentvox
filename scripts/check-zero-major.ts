/**
 * The 0.x release guard.
 *
 * Agent Vox releases on the 0.x line until the owner deliberately decides to cut 1.0. Under
 * semver's 0.x convention a breaking change is released as a `minor` bump (0.3.0 -> 0.4.0), but
 * Changesets maps a `major` changeset on a 0.x package straight to 1.0.0. One mis-chosen bump
 * type in `pnpm changeset` would therefore release 1.0.0 by accident, and a published version can
 * never be taken back.
 *
 * The guard covers every package Changesets *releases* (versions): public packages, plus private
 * ones when `.changeset/config.json` opts them in with `privatePackages.version` (this repo does,
 * for the vox agent plugin, whose version users see through the plugin marketplace). It fails when
 * any released package
 *   - has a package.json `version` already on a major line of 1 or higher, or
 *   - is asked for a `major` bump by a pending `.changeset/*.md` file.
 * Packages Changesets would skip (ignored, private without the opt-in, or versionless) are out of
 * scope.
 *
 * Workspace discovery, config reading, the skip rule and changeset parsing all come from the
 * libraries Changesets itself uses, so the guard sees exactly what `changeset version` would see.
 *
 * Run it with Node's native type stripping: `node scripts/check-zero-major.ts [rootDir]`.
 * Lifting the policy for a real 1.0 means changing or removing this guard on purpose.
 */
import { errorMessage } from "../packages/server/src/util/error-message.ts";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { defaultConfig, readConfig } from "@changesets/config";
import { parseChangesetFile } from "@changesets/parse";
import { shouldSkipPackage } from "@changesets/should-skip-package";
import { getPackages } from "@manypkg/get-packages";

/** The facts about one workspace package that the 0.x policy depends on. */
export interface WorkspacePackage {
  readonly name: string;
  /** The raw package.json `version`. */
  readonly version: string;
  /** Whether Changesets versions this package; the policy applies only to released packages. */
  readonly released: boolean;
  /** Path relative to the workspace root, used only to make messages actionable. */
  readonly relativeDir: string;
}

/** One pending changeset file, either parsed into releases or the reason it could not be parsed. */
export type PendingChangeset =
  | {
      readonly file: string;
      readonly releases: readonly { readonly name: string; readonly type: string }[];
    }
  | { readonly file: string; readonly parseError: string };

/**
 * A single reason the 0.x policy is (or would become) broken. Each kind carries enough context
 * for the contributor to find and fix the offending file.
 */
export type ZeroMajorViolation =
  | {
      readonly kind: "version-at-or-above-1";
      readonly pkg: string;
      readonly version: string;
      readonly dir: string;
    }
  | {
      readonly kind: "invalid-version";
      readonly pkg: string;
      readonly version: string;
      readonly dir: string;
    }
  | { readonly kind: "major-changeset"; readonly pkg: string; readonly file: string }
  | { readonly kind: "unparseable-changeset"; readonly file: string; readonly reason: string }
  | { readonly kind: "invalid-config"; readonly reason: string };

/** Matches a semver version and captures its major component (prerelease/build suffixes allowed). */
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Applies the 0.x policy to an already-loaded workspace. Pure, so every rule is unit-testable
 * without touching the filesystem.
 *
 * An unparseable changeset is a violation in its own right: if the guard cannot read the bump
 * types it cannot vouch that none of them is `major`, and `changeset version` would reject the
 * file anyway.
 */
export function findZeroMajorViolations(
  packages: readonly WorkspacePackage[],
  changesets: readonly PendingChangeset[],
): ZeroMajorViolation[] {
  const violations: ZeroMajorViolation[] = [];
  const released = new Map(packages.filter((p) => p.released).map((p) => [p.name, p]));

  for (const pkg of released.values()) {
    const major = SEMVER.exec(pkg.version)?.[1];
    if (major === undefined) {
      violations.push({
        kind: "invalid-version",
        pkg: pkg.name,
        version: pkg.version,
        dir: pkg.relativeDir,
      });
    } else if (Number(major) >= 1) {
      violations.push({
        kind: "version-at-or-above-1",
        pkg: pkg.name,
        version: pkg.version,
        dir: pkg.relativeDir,
      });
    }
  }

  for (const changeset of changesets) {
    if ("parseError" in changeset) {
      violations.push({
        kind: "unparseable-changeset",
        file: changeset.file,
        reason: changeset.parseError,
      });
      continue;
    }
    for (const release of changeset.releases) {
      // Bumps naming unreleased or unknown packages are not this guard's concern: unreleased
      // packages never get a version, and Changesets itself rejects unknown package names.
      if (release.type === "major" && released.has(release.name)) {
        violations.push({ kind: "major-changeset", pkg: release.name, file: changeset.file });
      }
    }
  }

  return violations;
}

/** Renders violations as the contributor-facing failure report. */
export function formatViolations(violations: readonly ZeroMajorViolation[]): string {
  const lines = violations.map((v) => {
    switch (v.kind) {
      case "version-at-or-above-1":
        return `  - ${v.pkg} (${v.dir}/package.json) is at version ${v.version}, which is past the 0.x line.`;
      case "invalid-version":
        return `  - ${v.pkg} (${v.dir}/package.json) has an invalid semver version ${JSON.stringify(v.version)}.`;
      case "major-changeset":
        return `  - ${v.file} requests a "major" bump of ${v.pkg}, which would release 1.0.0.`;
      case "unparseable-changeset":
        return `  - ${v.file} could not be parsed, so its bump types cannot be verified: ${firstLine(v.reason)}`;
      case "invalid-config":
        return `  - .changeset/config.json could not be read, so the released packages are unknown: ${firstLine(v.reason)}`;
    }
  });
  return [
    "0.x release guard failed:",
    ...lines,
    "",
    "Agent Vox stays on 0.x until the owner decides to release 1.0.",
    'While on 0.x, release breaking changes as a "minor" bump (0.3.0 -> 0.4.0) and everything else as "patch".',
    'Edit the changeset frontmatter to use "minor" instead of "major" (see RELEASING.md).',
  ].join("\n");
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? text;
}

function isMissingFile(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

/** The workspace's packages, classified by whether Changesets releases them. */
export interface LoadedWorkspace {
  readonly packages: WorkspacePackage[];
  /** Set when `.changeset/config.json` exists but is unreadable or invalid. */
  readonly configError?: string;
}

/**
 * Discovers the workspace's packages the way Changesets does and marks which ones it releases,
 * using the repo's Changesets config (or Changesets' defaults when there is no config file).
 */
export async function loadWorkspace(rootDir: string): Promise<LoadedWorkspace> {
  const workspace = await getPackages(rootDir);
  let config = defaultConfig;
  try {
    const result = await readConfig(rootDir, workspace);
    if (result.config === undefined) {
      return { packages: [], configError: result.errors.join("; ") };
    }
    config = result.config;
  } catch (err) {
    if (!isMissingFile(err)) {
      return { packages: [], configError: errorMessage(err) };
    }
  }
  const packages = workspace.packages.map((pkg) => ({
    name: pkg.packageJson.name,
    version: pkg.packageJson.version,
    released: !shouldSkipPackage(pkg, {
      ignore: config.ignore,
      allowPrivatePackages: config.privatePackages.version,
    }),
    relativeDir: pkg.relativeDir,
  }));
  return { packages };
}

/**
 * Reads every pending changeset under `<rootDir>/.changeset`, using the same file selection as
 * Changesets (Markdown files other than README.md). A missing folder means no pending changesets.
 */
export async function loadPendingChangesets(rootDir: string): Promise<PendingChangeset[]> {
  const dir = join(rootDir, ".changeset");
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    if (isMissingFile(err)) return [];
    throw err;
  }
  const files = entries.filter((f) => f.endsWith(".md") && f !== "README.md").sort();
  return Promise.all(
    files.map(async (name): Promise<PendingChangeset> => {
      const file = `.changeset/${name}`;
      const contents = await readFile(join(dir, name), "utf8");
      try {
        return { file, releases: parseChangesetFile(contents).releases };
      } catch (err) {
        return { file, parseError: errorMessage(err) };
      }
    }),
  );
}

/** Loads the workspace at `rootDir` and applies the 0.x policy to it. */
export async function checkZeroMajor(rootDir: string): Promise<ZeroMajorViolation[]> {
  const [workspace, changesets] = await Promise.all([
    loadWorkspace(rootDir),
    loadPendingChangesets(rootDir),
  ]);
  const violations = findZeroMajorViolations(workspace.packages, changesets);
  return workspace.configError === undefined
    ? violations
    : [{ kind: "invalid-config", reason: workspace.configError }, ...violations];
}

if (import.meta.main) {
  const rootDir = resolve(process.argv[2] ?? process.cwd());
  const violations = await checkZeroMajor(rootDir);
  if (violations.length > 0) {
    console.error(formatViolations(violations));
    process.exitCode = 1;
  } else {
    console.log("0.x release guard passed: no released package is at or headed for 1.0.");
  }
}
