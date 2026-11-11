/**
 * The contributor-skills guard.
 *
 * Skills for working on Agent Vox itself (running the bridge locally, releasing, ...) are the
 * contributor plugin `vox-dev`. It is a skills-directory plugin: Claude Code loads a folder under a
 * project's `.claude/skills/` that holds `.claude-plugin/plugin.json` as `<name>@skills-dir`, in
 * place from the checkout, and namespaces its skills `vox-dev:<skill>`. That namespace is what
 * marks them as contributor tooling beside the user plugin's `vox:` items, so this guard keeps
 * every contributor skill inside it and keeps user skills out:
 *
 *   - `.claude/skills/` holds only `vox-dev/`: any other entry would load as a plain, unprefixed
 *     project skill;
 *   - `vox-dev/` has no `SKILL.md` at its root: Claude Code loads that file as a plain skill
 *     named `vox-dev` wherever skills-directory plugins are blocked;
 *   - `vox-dev/.claude-plugin/plugin.json` names the plugin `vox-dev`, the namespace every
 *     reference (AGENTS.md, rules, the skills themselves) uses;
 *   - no contributor skill shares a name, by directory or frontmatter, with a skill of the user
 *     plugin, which a user installs and a contributor sees beside these.
 *
 * The other direction (the user plugin carries no contributor skill, no file the user plugin ships
 * mentions `vox-dev`, and the marketplace never offers this plugin) is
 * `packages/plugin-tests/scripts/validate.mjs`. Whether Claude Code really loads the plugin is
 * checked by `contributor-plugin-load.spec.ts` in the plugin tests package.
 *
 * Run it with Node's native type stripping: `node scripts/check-contributor-skills.ts [rootDir]`.
 *
 * @see https://code.claude.com/docs/en/plugins/loading (skills-directory plugins, `@skills-dir`)
 * @see https://code.claude.com/docs/en/skills (where skills load, frontmatter `name`)
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/** The contributor plugin's name: its namespace and its directory under `.claude/skills/`. */
export const CONTRIBUTOR_PLUGIN = "vox-dev";

/** Where, relative to the repository root, the user plugin (what a marketplace install copies) lives. */
export const USER_PLUGIN_DIR = "agent-plugins/vox";

/** Directory and frontmatter names of every skill directly under `skillsDir`; empty if it is missing. */
export function skillNames(skillsDir: string): Set<string> {
  const names = new Set<string>();
  if (!existsSync(skillsDir)) return names;
  for (const dir of readdirSync(skillsDir)) {
    if (dir.startsWith(".") || !statSync(join(skillsDir, dir)).isDirectory()) continue;
    names.add(dir);
    const skillFile = join(skillsDir, dir, "SKILL.md");
    if (!existsSync(skillFile)) continue;
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(skillFile, "utf8"))?.[1] ?? "";
    const name = /^name:\s*(\S+)\s*$/m.exec(frontmatter)?.[1];
    if (name !== undefined) names.add(name);
  }
  return names;
}

/** The plugin manifest's `name`, or why it cannot be read. */
function manifestName(path: string): { name: unknown } | { error: string } {
  try {
    const manifest: unknown = JSON.parse(readFileSync(path, "utf8"));
    return { name: typeof manifest === "object" && manifest !== null ? (manifest as Record<string, unknown>)["name"] : undefined };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Every way the repository under `rootDir` breaks the contributor-skills boundary, as messages a
 * contributor can act on. Empty when the boundary holds. Dotfiles (`.DS_Store`) are ignored.
 */
export function findContributorSkillProblems(rootDir: string): string[] {
  const problems: string[] = [];
  const skillsRoot = join(rootDir, ".claude", "skills");
  const pluginDir = join(skillsRoot, CONTRIBUTOR_PLUGIN);

  for (const entry of existsSync(skillsRoot) ? readdirSync(skillsRoot) : []) {
    if (entry.startsWith(".") || entry === CONTRIBUTOR_PLUGIN) continue;
    problems.push(
      `.claude/skills/${entry}: would load as a plain, unprefixed skill; contributor skills go in .claude/skills/${CONTRIBUTOR_PLUGIN}/skills/`,
    );
  }

  if (!existsSync(pluginDir)) {
    problems.push(`.claude/skills/${CONTRIBUTOR_PLUGIN}/ is missing (the contributor plugin)`);
    return problems;
  }
  if (existsSync(join(pluginDir, "SKILL.md")))
    problems.push(
      `.claude/skills/${CONTRIBUTOR_PLUGIN}/SKILL.md: a SKILL.md at the plugin's root loads as a plain skill where plugins are blocked; put skills under skills/<name>/`,
    );

  const manifest = manifestName(join(pluginDir, ".claude-plugin", "plugin.json"));
  if ("error" in manifest)
    problems.push(`.claude/skills/${CONTRIBUTOR_PLUGIN}/.claude-plugin/plugin.json: ${manifest.error}`);
  else if (manifest.name !== CONTRIBUTOR_PLUGIN)
    problems.push(
      `.claude/skills/${CONTRIBUTOR_PLUGIN}/.claude-plugin/plugin.json: name is ${JSON.stringify(manifest.name)}, must be "${CONTRIBUTOR_PLUGIN}" (the namespace every reference uses)`,
    );

  const userSkills = skillNames(join(rootDir, USER_PLUGIN_DIR, "skills"));
  for (const name of skillNames(join(pluginDir, "skills"))) {
    if (userSkills.has(name))
      problems.push(
        `.claude/skills/${CONTRIBUTOR_PLUGIN}/skills: "${name}" is a skill of the user plugin (${USER_PLUGIN_DIR}); user skills never live in the contributor plugin`,
      );
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const root = resolve(process.argv[2] ?? join(import.meta.dirname, ".."));
  const problems = findContributorSkillProblems(root);
  if (problems.length > 0) {
    console.error(`Contributor skills are out of place:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    process.exit(1);
  }
  console.log("contributor skills are all in the vox-dev plugin");
}
