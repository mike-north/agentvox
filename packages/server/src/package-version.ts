/**
 * The running package's version, sourced from `package.json` so every surface that reports a
 * version (HTTP health, MCP handshake) reflects the real release and cannot drift from it.
 *
 * The code that asks may sit at different depths below `package.json`: `src/` under tsx and
 * vitest, `dist/` or `dist/mcp/` in the bundled entry points, `dist/chunks/` in a split chunk. So
 * the version comes from the nearest `package.json` named `agentvox`, found by walking up, never
 * from a fixed relative path.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The published package whose version this module reports. */
const PACKAGE_NAME = "agentvox";

/** How many parent directories the walk climbs above its start; `dist/chunks/` needs two. */
const MAX_LEVELS_UP = 4;

let cachedVersion: string | undefined;

/** The `name` and `version` fields of the `package.json` in `dir`, or null if there is none to read. */
function readManifest(dir: string): { name: unknown; version: unknown } | null {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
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

/** Version from `package.json`, or `"0.0.0"` if it cannot be read. */
export function readPackageVersion(): string {
  cachedVersion ??= versionFromNearestPackage(dirname(fileURLToPath(import.meta.url)), PACKAGE_NAME) ?? "0.0.0";
  return cachedVersion;
}
