/**
 * Identifies the code executing in this process. Bundles carry the package version captured at
 * build time; source execution reads its nearest agentvox manifest. Updating a checkout must
 * never relabel an already-built artifact as code it does not contain.
 *
 * The adjacent manifest is separate diagnostic evidence: a differing version can explain a
 * stale build, while a missing manifest cannot establish a mismatch. Source/manifest equality
 * does not prove equal commits or equal page assets.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The published package whose version this module reports. */
const PACKAGE_NAME = "agentvox";

/** How many parent directories the walk climbs above its start; `dist/chunks/` needs two. */
const MAX_LEVELS_UP = 4;

/** Replaced with a package.json-derived string by the Node build; absent in source execution. */
declare const __AGENTVOX_BUILD_VERSION__: string;

/** Immutable artifact identity, or undefined when executing TypeScript directly. */
const buildVersion =
  typeof __AGENTVOX_BUILD_VERSION__ === "undefined" ? undefined : __AGENTVOX_BUILD_VERSION__;

/** The `name` and `version` fields of the `package.json` in `dir`, or null if there is none to read. */
function readManifest(dir: string): { name: unknown; version: unknown } | null {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      name?: unknown;
      version?: unknown;
    };
    return { name: pkg.name, version: pkg.version };
  } catch {
    return null;
  }
}

/**
 * The `version` of the first `package.json` named `name` found in `startDir` or up to four
 * directories above it, or null when none matches (or the match has no string version).
 */
export function versionFromNearestPackage(startDir: string, name: string): string | null {
  let dir = startDir;
  for (let level = 0; level <= MAX_LEVELS_UP; level++) {
    const manifest = readManifest(dir);
    if (manifest?.name === name) return typeof manifest.version === "string" ? manifest.version : null;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Executing artifact's build version, or the source manifest's version when no artifact exists. */
export function readPackageVersion(): string {
  return buildVersion ?? sourceVersion() ?? "0.0.0";
}

/** The adjacent package's current version, without caching away changes made during a run. */
function sourceVersion(): string | null {
  return versionFromNearestPackage(dirname(fileURLToPath(import.meta.url)), PACKAGE_NAME);
}

/**
 * The executing version plus evidence of a different source package, only when one is readable.
 * Source execution has no compiled artifact to become stale and therefore reports no mismatch.
 */
export function readPackageIdentity(): {
  readonly version: string;
  readonly sourceVersion?: string;
} {
  const version = readPackageVersion();
  const source = sourceVersion();
  return buildVersion !== undefined && source !== null && source !== version
    ? { version, sourceVersion: source }
    : { version };
}

/**
 * One line for a person or agent when this build's version differs from the package it sits in:
 * the checkout moved (usually on, sometimes back to an older branch) and nobody rebuilt, so what
 * runs is not what the source says. Null when they match, when running from source, or when the
 * source version cannot be read.
 */
export function staleBuildNote(identity: { readonly version: string; readonly sourceVersion?: string } = readPackageIdentity()): string | null {
  if (identity.sourceVersion === undefined) return null;
  return `this vox was built as ${identity.version}, but its package is now ${identity.sourceVersion}; run pnpm build to use the code in this checkout`;
}
