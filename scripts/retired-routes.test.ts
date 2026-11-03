/**
 * No shipped code, rule or current contributor guidance names a retired route.
 *
 * The terminal's old state and control routes (`/api/state`, `/api/voice/mute`, `/api/voice/end`,
 * `/api/page/focus`, `/api/bind`) were replaced by the surface contract: the snapshot and the
 * surface commands. This scan reads the packages, the plugin, the project rules and the
 * contributor guides for those paths, so a caller or a stale instruction cannot come back
 * unnoticed. Historical design docs, plans and changelogs record what once was and are not
 * scanned.
 *
 * A few files name the paths in order to forbid them or to assert they answer 404; each is
 * listed in {@link NAMES_THEM_TO_FORBID_THEM} and the list is kept as short as that.
 *
 * @see ../docs/plans/2026-11-02-architecture-plan.md (Task 23)
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");

/** What is scanned: directories walked, and single files read. */
const DIRECTORIES = ["packages", "agent-plugins", ".claude/rules"] as const;
const FILES = ["AGENTS.md", "CONTRIBUTING.md"] as const;

const RETIRED_ROUTE = /\/api\/state|\/api\/voice\/(?:mute|end)|\/api\/page\/focus|\/api\/bind/;

/** Directories that hold dependencies or build output, never source. */
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(["node_modules", "dist", "coverage", ".git"]);
/** Changelogs are history. Binary and map files are not text. */
const SKIPPED_FILE = /(?:^|\/)CHANGELOG\.md$|\.(?:png|ico|map|tgz)$/;

/** Files that name a retired path only to forbid it or to assert it is gone. */
const NAMES_THEM_TO_FORBID_THEM: ReadonlySet<string> = new Set([
  "scripts/retired-routes.test.ts",
  "packages/server/test/http/api.test.ts",
  "packages/server/test/http/retired-routes.test.ts",
  "packages/server/test/cli/voice-start.test.ts",
  "agent-plugins/vox/scripts/validate.mjs",
  "agent-plugins/vox/hooks/polling.test.tsx",
]);

function* walk(directory: string): Generator<string> {
  for (const entry of readdirSync(directory)) {
    if (SKIPPED_DIRECTORIES.has(entry)) continue;
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) yield* walk(path);
    else yield path;
  }
}

function scannedFiles(): string[] {
  const files = [...DIRECTORIES.flatMap((directory) => [...walk(join(ROOT, directory))]), ...FILES.map((file) => join(ROOT, file))];
  return files.map((file) => relative(ROOT, file)).filter((file) => !SKIPPED_FILE.test(file));
}

describe("retired state and control routes", () => {
  it("scans a meaningful set of files", () => {
    const files = scannedFiles();
    expect(files).toContain("packages/server/src/server.ts");
    expect(files).toContain("agent-plugins/vox/scripts/voice-start.sh");
    expect(files).toContain(".claude/rules/live-bridge.md");
    expect(files).toContain("CONTRIBUTING.md");
    expect(files.some((file) => file.endsWith("CHANGELOG.md"))).toBe(false);
  });

  it("are named by no file but the ones that forbid them", () => {
    const offenders = scannedFiles()
      .filter((file) => !NAMES_THEM_TO_FORBID_THEM.has(file))
      .filter((file) => RETIRED_ROUTE.test(readFileSync(join(ROOT, file), "utf8")));
    expect(offenders).toEqual([]);
  });

  it("are all named by the files that forbid them, so the list stays honest", () => {
    for (const file of NAMES_THEM_TO_FORBID_THEM) {
      expect({ file, names: RETIRED_ROUTE.test(readFileSync(join(ROOT, file), "utf8")) }).toEqual({ file, names: true });
    }
  });
});
