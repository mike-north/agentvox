/**
 * Keeps each agent plugin's version identical across the files that declare it.
 *
 * An agent plugin under `agent-plugins/<name>/` (the plugins root set in `aipm.repo.ts`) states
 * its version in:
 *   - `package.json` `version`: the workspace package Changesets versions. This is the source of
 *     truth; `changeset version` bumps it from pending changesets.
 *   - `.claude-plugin/plugin.json` `version`: what Claude Code reads to tell installed copies
 *     apart and offer updates.
 *   - `.plugin/plugin.json` `version`: what Open Plugins hosts read to identify the release.
 *   - `.codex-plugin/plugin.json` `version`: the Codex plugin release identity.
 *   - `aipm.config.ts` `version`: what the aipm toolkit builds and validates the plugin with.
 *
 * Changesets only knows about package.json, so the release workflow runs this script right after
 * `changeset version` (root script `version-packages`) to carry the new version into the other
 * files. With `--check` it changes nothing and fails if any file disagrees, which `pnpm check`
 * uses to catch a hand edit that touched only one of them.
 *
 * Plugin folders without a package.json are not versioned by Changesets and are left alone.
 *
 * Run with Node's native type stripping: `node scripts/sync-plugin-versions.ts [--check] [rootDir]`.
 */
import { errorMessage } from "../packages/server/src/util/error-message.ts";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** Directory holding one folder per agent plugin; mirrors `pluginsRoot` in aipm.repo.ts. */
export const PLUGINS_ROOT = "agent-plugins";

/** Folders under the plugins root that hold build output rather than a plugin. */
const NON_PLUGIN_DIRS = new Set(["dist"]);

/**
 * A file that restates the plugin version, and how to find the one version declaration in it.
 * Each pattern must match exactly once: zero or several matches mean the file's shape changed
 * and a silent edit could hit the wrong field.
 */
interface VersionTarget {
  readonly path: string;
  readonly pattern: RegExp;
}

export const VERSION_TARGETS: readonly VersionTarget[] = [
  { path: ".claude-plugin/plugin.json", pattern: /("version"\s*:\s*")([^"]*)(")/g },
  { path: "aipm.config.ts", pattern: /(\bversion\s*:\s*")([^"]*)(")/g },
  { path: ".plugin/plugin.json", pattern: /("version"\s*:\s*")([^"]*)(")/g },
  { path: ".codex-plugin/plugin.json", pattern: /("version"\s*:\s*")([^"]*)(")/g },
];

/** Outcome of reconciling one target file's text against the plugin's package.json version. */
export type TextSync =
  | { readonly ok: true; readonly current: string; readonly text: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Rewrites the single version declaration in `text` to `version`, leaving every other byte
 * alone so the file's formatting survives.
 */
export function syncVersionText(text: string, pattern: RegExp, version: string): TextSync {
  const matches = [...text.matchAll(pattern)];
  const match = matches[0];
  if (matches.length !== 1 || match === undefined) {
    return {
      ok: false,
      reason: `expected exactly one version declaration, found ${String(matches.length)}`,
    };
  }
  const [whole, before = "", current = "", after = ""] = match;
  const start = match.index;
  return {
    ok: true,
    current,
    text: text.slice(0, start) + before + version + after + text.slice(start + whole.length),
  };
}

/** One file whose version disagreed with (or could not be compared to) its package.json. */
export interface PluginVersionProblem {
  readonly file: string;
  readonly message: string;
}

export interface SyncReport {
  /** Files rewritten (write mode) or that would need rewriting (check mode). */
  readonly outOfSync: { readonly file: string; readonly from: string; readonly to: string }[];
  /** Files that could not be read or reconciled; always a failure. */
  readonly problems: PluginVersionProblem[];
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return undefined;
    throw err;
  }
}

/** Reads `version` from a package.json, or explains why it has none usable. */
function packageVersion(text: string): { version: string } | { reason: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return { reason: `invalid JSON: ${errorMessage(err)}` };
  }
  if (typeof json === "object" && json !== null && "version" in json) {
    const { version } = json;
    if (typeof version === "string" && version !== "") return { version };
  }
  return { reason: "has no string version" };
}

/**
 * Reconciles every versioned plugin under `<rootDir>/agent-plugins`. In write mode out-of-sync
 * files are rewritten; with `check` they are only reported.
 */
export async function syncPluginVersions(
  rootDir: string,
  { check }: { readonly check: boolean },
): Promise<SyncReport> {
  const report: SyncReport = { outOfSync: [], problems: [] };
  const pluginsDir = join(rootDir, PLUGINS_ROOT);
  let entries;
  try {
    entries = await readdir(pluginsDir, { withFileTypes: true });
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return report;
    throw err;
  }
  const plugins = entries
    .filter((e) => e.isDirectory() && !NON_PLUGIN_DIRS.has(e.name))
    .map((e) => e.name)
    .sort();

  for (const plugin of plugins) {
    const pluginDir = join(pluginsDir, plugin);
    const manifestText = await readText(join(pluginDir, "package.json"));
    if (manifestText === undefined) continue;
    const manifest = packageVersion(manifestText);
    if ("reason" in manifest) {
      report.problems.push({
        file: `${PLUGINS_ROOT}/${plugin}/package.json`,
        message: manifest.reason,
      });
      continue;
    }

    for (const target of VERSION_TARGETS) {
      const file = `${PLUGINS_ROOT}/${plugin}/${target.path}`;
      const text = await readText(join(pluginDir, target.path));
      if (text === undefined) {
        report.problems.push({ file, message: "is missing" });
        continue;
      }
      const synced = syncVersionText(text, target.pattern, manifest.version);
      if (!synced.ok) {
        report.problems.push({ file, message: synced.reason });
        continue;
      }
      if (synced.current === manifest.version) continue;
      report.outOfSync.push({ file, from: synced.current, to: manifest.version });
      if (!check) await writeFile(join(pluginDir, target.path), synced.text);
    }
  }
  return report;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const rootDir = resolve(args.find((a) => a !== "--check") ?? process.cwd());
  const { outOfSync, problems } = await syncPluginVersions(rootDir, { check });

  for (const p of problems) console.error(`${p.file}: ${p.message}`);
  if (check && outOfSync.length > 0) {
    for (const o of outOfSync) {
      console.error(`${o.file}: version ${o.from} does not match package.json ${o.to}`);
    }
    console.error(
      "Plugin versions are out of sync. Run `node scripts/sync-plugin-versions.ts` to copy each " +
        "plugin's package.json version into the plugin manifests and aipm.config.ts.",
    );
  } else {
    for (const o of outOfSync) console.log(`${o.file}: ${o.from} -> ${o.to}`);
  }
  if (problems.length > 0 || (check && outOfSync.length > 0)) process.exitCode = 1;
  else if (outOfSync.length === 0) console.log("Plugin versions are in sync.");
}
