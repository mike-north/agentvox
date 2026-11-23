/**
 * Claude Code really loads the contributor plugin from a checkout: a fresh session started at the
 * repository root, in a trusted folder, lists the plugin `vox-dev@skills-dir` with exactly the
 * contributor skills, each namespaced `vox-dev:`, and none of them unprefixed.
 *
 * Shown by the real `claude` CLI, not inferred from files: each case starts `claude -p` with a
 * throwaway `CLAUDE_CONFIG_DIR` and `HOME` (never the user's own config, installs or skills), with
 * the folder's trust recorded there the way accepting the trust dialog once records it, and reads
 * the session's `init` event, which Claude Code prints before any model call. The run is stopped as
 * soon as that event arrives; no credentials are passed and the API base URL points at a closed
 * port, so no model request is made.
 *
 * Cases that break the plugin (a wrong manifest name, a skill moved out of it) run against a copy of
 * the repository's `.claude/` in a throwaway project, and must be refused.
 *
 * @see https://code.claude.com/docs/en/plugins/loading (skills-directory plugins, trust check, `@skills-dir`)
 * @see https://code.claude.com/docs/en/headless (`--output-format stream-json`, the `init` message)
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const installedPlugin = process.env["VOX_PLUGIN_SOURCE"] ?? "";
const repoRoot = resolve(installedPlugin, "..", "..");

/** The contributor plugin's contents, as AGENTS.md lists them. */
const CONTRIBUTOR_SKILLS = ["add-changeset", "preview-companion-page", "release", "run-agentvox-locally"];
const PLUGIN_ID = "vox-dev@skills-dir";

/** How long one session may take to print its `init` event. */
const INIT_TIMEOUT_MS = 60_000;

/** What a fresh session reports having loaded. */
interface SessionListing {
  readonly skills: readonly string[];
  readonly plugins: readonly { readonly source: string; readonly path: string }[];
}

/** Environment variables that could hand the child real credentials or extra plugins. */
const STRIPPED_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_PLUGIN_DIRS",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
];

/** The `claude` binary on PATH, resolved before HOME is replaced (a version-manager shim needs HOME). */
function claudeBinary(): string {
  const found = spawnSync("sh", ["-c", "command -v claude"], { encoding: "utf8" });
  const path = found.stdout.trim();
  if (found.status !== 0 || path === "") throw new Error("the claude CLI is not on PATH; the plugin tests need it");
  return realpathSync(path);
}

/**
 * The paths whose trust lets a session in `project` load repository plugins: the project itself,
 * and, for a linked git worktree, its main checkout under both the git-reported path and the
 * path recorded in the worktree gitdir. Claude Code may look up the latter without resolving
 * symlinks; both forms refer to the same repository trust decision.
 */
function trustedPaths(project: string): string[] {
  const common = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: project,
    encoding: "utf8",
  });
  if (common.status !== 0) return [project];
  const commonDir = common.stdout.trim();
  const mainCheckout = dirname(commonDir);
  const paths = new Set([project, mainCheckout, realpathSync(mainCheckout)]);
  try {
    const pointer = readFileSync(join(project, ".git"), "utf8").trim();
    if (pointer.startsWith("gitdir: ")) {
      const gitdir = resolve(project, pointer.slice("gitdir: ".length));
      const worktrees = dirname(gitdir);
      const recordedCommon = dirname(worktrees);
      if (basename(worktrees) === "worktrees" && realpathSync(recordedCommon) === realpathSync(commonDir)) {
        paths.add(dirname(recordedCommon));
      }
    }
  } catch {
    // A non-worktree project has a .git directory rather than a gitdir file.
  }
  return [...paths];
}

describe("the contributor plugin as Claude Code loads it", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(prefix: string): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  }

  /** Starts a fresh, trusted session in `projectDir` and returns its `init` listing. */
  async function sessionIn(projectDir: string, paths?: string[]): Promise<SessionListing> {
    const project = realpathSync(projectDir);
    const scratch = tempDir("vox-dev-load-");
    const configDir = join(scratch, "config");
    const home = join(scratch, "home");
    mkdirSync(configDir);
    mkdirSync(home);
    const trusted = Object.fromEntries((paths ?? trustedPaths(project)).map((path) => [path, { hasTrustDialogAccepted: true }]));
    writeFileSync(join(configDir, ".claude.json"), JSON.stringify({ projects: trusted }));
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !STRIPPED_ENV.includes(name)),
    );
    const env: NodeJS.ProcessEnv = {
      ...inherited,
      HOME: home,
      CLAUDE_CONFIG_DIR: configDir,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
    };

    const child = spawn(claudeBinary(), ["-p", "hi", "--output-format", "stream-json", "--verbose"], {
      cwd: project,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return await new Promise<SessionListing>((resolveListing, reject) => {
      let buffered = "";
      let stderr = "";
      let listing: SessionListing | undefined;
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`no init event within ${INIT_TIMEOUT_MS} ms; stderr: ${stderr}`));
      }, INIT_TIMEOUT_MS);
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.stdout.on("data", (chunk: Buffer) => {
        buffered += chunk.toString();
        for (let newline = buffered.indexOf("\n"); newline !== -1; newline = buffered.indexOf("\n")) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          if (listing !== undefined || !line.includes('"subtype":"init"')) continue;
          listing = JSON.parse(line) as SessionListing;
          child.kill("SIGTERM");
        }
      });
      // Settles only once the child has exited, so nothing is still writing to its config
      // directory when the test's temp directories are removed.
      child.on("exit", (code) => {
        clearTimeout(timer);
        if (listing !== undefined) resolveListing(listing);
        else reject(new Error(`claude exited (${code}) before its init event; stderr: ${stderr}`));
      });
    });
  }

  /** Every way `listing` differs from the contributor plugin loaded with exactly its skills. */
  function loadProblems(listing: SessionListing): string[] {
    const problems: string[] = [];
    if (!listing.plugins.some((p) => p.source === PLUGIN_ID)) problems.push(`${PLUGIN_ID} is not loaded`);
    const namespaced = listing.skills.filter((s) => s.startsWith("vox-dev:")).sort();
    const expected = CONTRIBUTOR_SKILLS.map((s) => `vox-dev:${s}`).sort();
    if (JSON.stringify(namespaced) !== JSON.stringify(expected))
      problems.push(`vox-dev skills are [${namespaced.join(", ")}], expected [${expected.join(", ")}]`);
    for (const skill of CONTRIBUTOR_SKILLS) {
      if (listing.skills.includes(skill)) problems.push(`${skill} loads unprefixed`);
    }
    return problems;
  }

  /** A throwaway project holding a copy of the repository's `.claude/` (skills and settings). */
  function copyOfProject(): string {
    const project = tempDir("vox-dev-project-");
    cpSync(join(repoRoot, ".claude"), join(project, ".claude"), { recursive: true });
    return project;
  }

  it(
    "loads the contributor plugin when the main checkout in the worktree gitdir is symlinked",
    async () => {
      const root = tempDir("vox-dev-worktree-");
      const main = join(root, "main");
      const alias = join(root, "old-main");
      const project = join(root, "worktree");
      mkdirSync(main);
      const git = (cwd: string, args: string[]): string => {
        const result = spawnSync("git", args, { cwd, encoding: "utf8" });
        if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      git(main, ["init"]);
      git(main, ["fetch", "--no-tags", repoRoot, "HEAD"]);
      git(main, ["worktree", "add", "--no-checkout", "--detach", project, "FETCH_HEAD"]);
      renameSync(main, alias);
      symlinkSync(alias, main);
      cpSync(join(repoRoot, ".claude"), join(project, ".claude"), { recursive: true });
      expect(loadProblems(await sessionIn(project, [project, alias]))).not.toEqual([]);
      expect(loadProblems(await sessionIn(project, [project, main]))).toEqual([]);
      expect(loadProblems(await sessionIn(project))).toEqual([]);
    },
    3 * INIT_TIMEOUT_MS + 5_000,
  );

  it(
    "loads vox-dev@skills-dir from the repository root with the four namespaced skills",
    async () => {
      const listing = await sessionIn(repoRoot);
      expect(loadProblems(listing)).toEqual([]);
      const plugin = listing.plugins.find((p) => p.source === PLUGIN_ID);
      expect(plugin?.path).toBe(join(realpathSync(repoRoot), ".claude", "skills", "vox-dev"));
    },
    INIT_TIMEOUT_MS + 5_000,
  );

  it(
    "loads it the same from an unmodified copy (the copy is a fair stand-in)",
    async () => {
      expect(loadProblems(await sessionIn(copyOfProject()))).toEqual([]);
    },
    INIT_TIMEOUT_MS + 5_000,
  );

  it(
    "is refused when the manifest names another plugin",
    async () => {
      const project = copyOfProject();
      writeFileSync(
        join(project, ".claude", "skills", "vox-dev", ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "vox-tools", description: "renamed" }),
      );
      expect(loadProblems(await sessionIn(project))).toEqual([
        `${PLUGIN_ID} is not loaded`,
        "vox-dev skills are [], expected [vox-dev:add-changeset, vox-dev:preview-companion-page, vox-dev:release, vox-dev:run-agentvox-locally]",
      ]);
    },
    INIT_TIMEOUT_MS + 5_000,
  );

  it(
    "is refused when a skill is moved out of the plugin",
    async () => {
      const project = copyOfProject();
      const skills = join(project, ".claude", "skills");
      renameSync(join(skills, "vox-dev", "skills", "release"), join(skills, "release"));
      expect(loadProblems(await sessionIn(project))).toEqual([
        "vox-dev skills are [vox-dev:add-changeset, vox-dev:preview-companion-page, vox-dev:run-agentvox-locally], expected [vox-dev:add-changeset, vox-dev:preview-companion-page, vox-dev:release, vox-dev:run-agentvox-locally]",
        "release loads unprefixed",
      ]);
    },
    INIT_TIMEOUT_MS + 5_000,
  );
});
