/**
 * The pinned-actions guard.
 *
 * Every `uses:` in `.github/workflows/*.yml` that names a third-party action must name a full
 * 40-hex commit SHA, never a tag or branch. A tag can be moved by whoever controls the action's
 * repository, and the release workflow holds `id-token: write`, so a moved tag could publish
 * `agentvox`. A trailing `# vX.Y.Z` comment records which release the commit is; Dependabot's
 * `github-actions` ecosystem keeps SHA and comment current.
 *
 * Local actions (`./...`) and `docker://` references are not fetched from a movable ref on
 * GitHub and are out of scope. Commented-out lines are ignored.
 *
 * The scan is line-based (the workspace has no direct YAML dependency). It recognises `uses` as a
 * block key (`uses: x`, `- uses: x`) and inside a flow mapping (`- { name: n, uses: x }`).
 * Keys and values may be plain, single-quoted or double-quoted. Spaces and tabs may separate the
 * key from its colon. A value it cannot read as a plain reference (an anchor `&a x`, an alias `*a`,
 * or a folded or literal scalar `>`/`|`) is reported as written, so such a line fails closed and
 * must be rewritten as a plain reference.
 *
 * Run it with Node's native type stripping: `node scripts/check-pinned-actions.ts [rootDir]`.
 */
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** One `uses:` reference that is not pinned to a full commit SHA. */
export interface UnpinnedAction {
  /** Workflow file name, as given to {@link findUnpinnedActions}. */
  readonly file: string;
  /** 1-based line of the `uses:` key. */
  readonly line: number;
  /** The reference exactly as written, without quotes or trailing comment. */
  readonly uses: string;
}

const FULL_SHA = /^[0-9a-f]{40}$/;
/** `uses` as a key at the start of a block entry or after `{` / `,` in a flow mapping, then its value. */
const USES_KEY =
  /(?:^\s*(?:-\s+)?|[{,]\s*)(?:uses|"uses"|'uses')[ \t]*:\s*(?:"([^"]*)"|'([^']*)'|([^\s#,}][^#,}]*?))\s*(?=$|[#,}])/g;

/** Finds every non-local, non-docker `uses:` in one workflow's text whose ref is not a full SHA. */
export function findUnpinnedActions(file: string, yaml: string): UnpinnedAction[] {
  const found: UnpinnedAction[] = [];
  yaml.split("\n").forEach((text, index) => {
    if (text.trimStart().startsWith("#")) return;
    for (const match of text.matchAll(USES_KEY)) {
      const uses = (match[1] ?? match[2] ?? match[3] ?? "").trim();
      if (uses.startsWith("./") || uses.startsWith("docker://")) continue;
      const ref = uses.includes("@") ? uses.slice(uses.lastIndexOf("@") + 1) : "";
      if (!FULL_SHA.test(ref)) found.push({ file, line: index + 1, uses });
    }
  });
  return found;
}

/** Scans every workflow under `<rootDir>/.github/workflows`. */
export async function scanWorkflows(rootDir: string): Promise<UnpinnedAction[]> {
  const dir = join(rootDir, ".github", "workflows");
  const names = (await readdir(dir)).filter((n) => /\.ya?ml$/.test(n)).sort();
  const all: UnpinnedAction[] = [];
  for (const name of names) {
    all.push(...findUnpinnedActions(name, await readFile(join(dir, name), "utf8")));
  }
  return all;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const root = resolve(process.argv[2] ?? join(import.meta.dirname, ".."));
  const unpinned = await scanWorkflows(root);
  if (unpinned.length > 0) {
    console.error("Workflow actions must be pinned to a full commit SHA:");
    for (const u of unpinned) console.error(`  ${u.file}:${String(u.line)}  ${u.uses}`);
    process.exit(1);
  }
  console.log("All workflow actions are pinned to commit SHAs.");
}
