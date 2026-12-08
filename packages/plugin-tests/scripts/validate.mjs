// Validates what users install: the agentvox plugin's static files (JSON syntax and the structural rules
// Claude Code relies on), and that no test, fixture or development config is in the installed
// directory. Exits non-zero with a list of problems. Run via `pnpm check` in this package.
//
// Usage: node scripts/validate.mjs [plugin directory]   (default: the repo's user plugin)
//
// Schema references:
//   https://code.claude.com/docs/en/plugins/components  (plugin layout, hooks/hooks.json)
//   https://code.claude.com/docs/en/hooks               (hook fields)
//   https://code.claude.com/docs/en/plugins/create-marketplace (marketplace.json)
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(process.argv[2] ?? join(here, "..", "..", "..", "agent-plugins", "agentvox"));
const repoRoot = resolve(pluginRoot, "..", "..");
const problems = [];

function fail(message) {
  problems.push(message);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    fail(`${path}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

function frontmatter(path) {
  const text = readFileSync(path, "utf8");
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) {
    fail(`${path}: missing YAML frontmatter`);
    return "";
  }
  return match[1];
}

// --- plugin.json ---------------------------------------------------------------------------
const manifest = readJson(join(pluginRoot, ".claude-plugin", "plugin.json"));
const packageJson = readJson(join(pluginRoot, "package.json"));
if (manifest) {
  if (typeof manifest.name !== "string" || manifest.name === "")
    fail("plugin.json: `name` is required");
  if (packageJson && manifest.version !== packageJson.version) {
    fail(
      `plugin.json version (${manifest.version}) must match package.json (${packageJson.version})`,
    );
  }
  // The aipm support envelope carries the release version too; `aipm validate` does not compare
  // it with the Claude manifest, so drift is caught here.
  const aipmConfig = readFileSync(join(pluginRoot, "aipm.config.ts"), "utf8");
  const aipmVersion = /^\s*version:\s*["']([^"']+)["']/m.exec(aipmConfig)?.[1];
  if (aipmVersion !== manifest.version) {
    fail(`aipm.config.ts version (${aipmVersion}) must match plugin.json (${manifest.version})`);
  }
}

// --- types contract ------------------------------------------------------------------------
// plugin.json omits `types` (the aipm Claude manifest schema does not know the field), so Claude
// Code reads the hooks module's state contract from its default location, which must exist.
if (manifest && manifest.types !== undefined)
  fail("plugin.json: omit `types`; the contract lives at the default ./types/index.d.ts");
if (!existsSync(join(pluginRoot, "types", "index.d.ts")))
  fail("types/index.d.ts is missing (the hooks module's state contract)");

// --- hooks/hooks.json ----------------------------------------------------------------------
// Each event runs `scripts/bridge-hook.sh <endpoint name> <curl seconds>` as a command hook, not an
// `http` hook: Claude Code shows a failed `http` hook as a hook error, so a bridge that is not
// running would put a red line under every prompt. The script is the one place the hooks reach
// the bridge, and it always exits 0.
const EXPECTED_HOOKS = {
  UserPromptSubmit: "user-prompt-submit",
  Stop: "stop",
  PostToolUse: "post-tool-use",
  PermissionRequest: "permission-request",
  Notification: "notification",
};
const hooksFile = readJson(join(pluginRoot, "hooks", "hooks.json"));
if (hooksFile) {
  const events = hooksFile.hooks ?? {};
  for (const [event, name] of Object.entries(EXPECTED_HOOKS)) {
    const groups = events[event];
    if (!Array.isArray(groups) || groups.length === 0) {
      fail(`hooks.json: missing ${event} hook`);
      continue;
    }
    for (const group of groups) {
      for (const hook of group.hooks ?? []) {
        if (hook.type !== "command") fail(`hooks.json: ${event} hook must have type "command"`);
        const match = /^bash "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/bridge-hook\.sh" (\S+) (\d+)$/.exec(
          hook.command ?? "",
        );
        if (!match || match[1] !== name)
          fail(`hooks.json: ${event} command must run bridge-hook.sh ${name} <seconds>`);
        if (!Number.isInteger(hook.timeout) || hook.timeout <= 0)
          fail(`hooks.json: ${event} needs a positive integer timeout (seconds)`);
        else if (match && Number(match[2]) >= hook.timeout)
          fail(`hooks.json: ${event} curl bound must be under the hook timeout`);
        if (hook.onFailure === "block")
          fail(`hooks.json: ${event} must never block the session when the server is down`);
        if (event !== "PermissionRequest" && hook.timeout > 5)
          fail(`hooks.json: ${event} timeout must be 5s or less`);
      }
    }
  }
  for (const event of Object.keys(events)) {
    if (!(event in EXPECTED_HOOKS)) fail(`hooks.json: unexpected hook event ${event}`);
  }
}
if (!existsSync(join(pluginRoot, "scripts", "bridge-hook.sh")))
  fail("scripts/bridge-hook.sh is missing (the command every hook runs)");

// --- command and skill ---------------------------------------------------------------------
// `/agentvox:vox` is named by this file and answered by the hooks module's `command.run` hook, so it
// spends no model turn when the band is loaded. The global `/vox` shortcut is registered only if the host grants its
// name; the qualified file command remains available when that shortcut belongs to another plugin.
// The file offers the bound startup path on hosts without the module.
const voicePath = join(pluginRoot, "commands", "vox.md");
if (!existsSync(voicePath)) fail("commands/vox.md is missing (it names /agentvox:vox)");
else {
  const voice = readFileSync(voicePath, "utf8");
  if (/^disable-model-invocation:\s*true\s*$/m.test(frontmatter(voicePath)))
    fail("commands/vox.md must be model-invocable");
  if (!voice.includes("start-bridge.sh\" --ring") || !voice.includes("CLAUDE_CODE_SESSION_ID"))
    fail("commands/vox.md must ring for the invoking session without the band");
}
// The phone-link file can reach the model, even with its invocation intent declared. It is
// help only: shell expansion or tool grants here would bypass the command hook's origin gate.
const linkPath = join(pluginRoot, "commands", "link.md");
if (!existsSync(linkPath)) fail("commands/link.md is missing (it names /agentvox:link)");
else {
  const link = readFileSync(linkPath, "utf8");
  if (!/^disable-model-invocation:\s*true\s*$/m.test(frontmatter(linkPath)))
    fail("commands/link.md: frontmatter must set `disable-model-invocation: true`");
  if (/allowed-tools|```|!\s*`/.test(link))
    fail("commands/link.md must run nothing (no allowed-tools, command block or shell expansion)");
}
const skillPath = join(pluginRoot, "skills", "voice-etiquette", "SKILL.md");
const skillMeta = frontmatter(skillPath);
if (!/^description:\s*\S/m.test(skillMeta)) fail("SKILL.md: frontmatter needs a description");
if (!/^name:\s*voice-etiquette\s*$/m.test(skillMeta))
  fail("SKILL.md: frontmatter `name` must be voice-etiquette");
// The skill is guidance Claude loads on `[agentvox · request` messages; a user never runs it, so it
// stays out of the `/` menu (`user-invocable: false`) while the model can still load it (so
// `disable-model-invocation` must not be set).
// @see https://code.claude.com/docs/en/skills (frontmatter reference)
if (!/^user-invocable:\s*false\s*$/m.test(skillMeta))
  fail("SKILL.md: frontmatter must set `user-invocable: false` (keep it out of the / menu)");
if (/^disable-model-invocation:\s*true\s*$/m.test(skillMeta))
  fail(
    "SKILL.md: frontmatter must not set `disable-model-invocation: true` (Claude loads this skill)",
  );
const startBridgePath = join(pluginRoot, "scripts", "start-bridge.sh");
if (!existsSync(startBridgePath)) {
  fail("scripts/start-bridge.sh is missing (run by Call and /agentvox:vox when no bridge answers)");
} else {
  // The start script only starts a bridge; the band sends every command. Neither a command route
  // nor a retired control route belongs in it.
  const starter = readFileSync(startBridgePath, "utf8");
  for (const route of ["/api/surface/commands", "/api/bind", "/api/page/focus"]) {
    if (starter.includes(route)) fail(`scripts/start-bridge.sh must not use ${route}`);
  }
}

// --- nothing but user-facing material ships ------------------------------------------------
// A marketplace install copies the whole plugin directory to every user's machine. The plugin's
// tests, fixtures and test config live in packages/plugin-tests and may not drift back into it.
// Files that exist to build, lint or test the plugin, never to run it.
const NOT_SHIPPED_FILE = [
  [/\.(?:test|spec)\.[cm]?[jt]sx?$/, "a test or spec file"],
  [/\.test\.sh$/, "a shell test"],
  [/\.snap$/, "a snapshot"],
  [/^vitest\./, "a vitest config"],
  [/^jest\./, "a jest config"],
  [/^eslint\.config\./, "an eslint config"],
  [/^\.eslintrc(?:\.|$)/, "an eslint config"],
  [/^tsconfig(?:\.[\w-]+)?\.json$/, "a tsconfig"],
];
/** Paths (relative to the plugin) of development tooling that has a fixed location. */
const NOT_SHIPPED_PATH = new Map([["scripts/validate.mjs", "the plugin validator"]]);
const NOT_SHIPPED_DIRECTORY = new Set([
  "testing",
  "test",
  "tests",
  "e2e",
  "__tests__",
  "__mocks__",
  "__snapshots__",
  "fixtures",
  "__fixtures__",
  "fakes",
]);
const SHIPPED_ROOTS_SKIPPED = new Set(["node_modules", ".claude-plugin/types"]);

function walkInstalled(dir, relativeDir = "") {
  for (const name of readdirSync(dir)) {
    const relativePath = relativeDir === "" ? name : `${relativeDir}/${name}`;
    if (SHIPPED_ROOTS_SKIPPED.has(name) || SHIPPED_ROOTS_SKIPPED.has(relativePath)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (NOT_SHIPPED_DIRECTORY.has(name))
        fail(`${relativePath}/: tests, testing fakes and fixtures must not ship in the installed plugin (they belong in packages/plugin-tests)`);
      else walkInstalled(path, relativePath);
      continue;
    }
    const tool = NOT_SHIPPED_PATH.get(relativePath);
    if (tool !== undefined)
      fail(`${relativePath}: ${tool} must not ship in the installed plugin (it belongs in packages/plugin-tests)`);
    for (const [pattern, what] of NOT_SHIPPED_FILE) {
      if (pattern.test(name))
        fail(`${relativePath}: ${what} must not ship in the installed plugin (it belongs in packages/plugin-tests)`);
    }
  }
}
walkInstalled(pluginRoot);

// --- user skills only ----------------------------------------------------------------------
// The plugin's skills are the ones a user of Agent Vox needs. Skills for working on Agent Vox
// itself belong to the contributor plugin, `vox-dev`, which loads from a checkout's
// `.claude/skills/vox-dev/` and is never published; none of them may reach an install, no file the
// plugin ships may mention it, and no user skill may share a name with one (the name would then
// mean two things in a contributor's session). `scripts/check-contributor-skills.ts` at the repo
// root guards the other direction.
const USER_SKILLS = new Set(["voice-etiquette", "voice-shell-session", "vox-feedback"]);

// The contributor plugin is the one plugin under `.claude/skills/` (the root guard holds it to a
// single entry named like its manifest), so its name is read from its own manifest, not repeated.
// A tree without it (a plugin staged alone) has nothing to refuse.
const CONTRIBUTOR_SKILLS_ROOT = join(repoRoot, ".claude", "skills");
const contributorDir = (existsSync(CONTRIBUTOR_SKILLS_ROOT) ? readdirSync(CONTRIBUTOR_SKILLS_ROOT) : []).find(
  (dir) => existsSync(join(CONTRIBUTOR_SKILLS_ROOT, dir, ".claude-plugin", "plugin.json")),
);
const CONTRIBUTOR_PLUGIN = join(CONTRIBUTOR_SKILLS_ROOT, contributorDir ?? "vox-dev");
const CONTRIBUTOR_PLUGIN_NAME =
  contributorDir === undefined ? "" : (readJson(join(CONTRIBUTOR_PLUGIN, ".claude-plugin", "plugin.json"))?.name ?? "");

// No file the plugin ships mentions the contributor plugin's namespace (`vox-dev`, `vox-dev:<skill>`).
// A user who reads such a reference, or a model that follows it, would look for a skill an install
// does not have. Every text file is scanned, including hook scripts, commands and the README.
function scanForContributorReferences(dir, relativeDir = "") {
  for (const name of readdirSync(dir)) {
    const relativePath = relativeDir === "" ? name : `${relativeDir}/${name}`;
    if (name === "node_modules") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      scanForContributorReferences(path, relativePath);
      continue;
    }
    const bytes = readFileSync(path);
    if (bytes.includes(0)) continue; // binary
    bytes
      .toString("utf8")
      .split("\n")
      .forEach((line, index) => {
        if (CONTRIBUTOR_PLUGIN_NAME !== "" && line.includes(CONTRIBUTOR_PLUGIN_NAME))
          fail(
            `${relativePath}:${index + 1}: mentions the contributor plugin "${CONTRIBUTOR_PLUGIN_NAME}", which an install does not have; the user plugin never refers to it`,
          );
      });
  }
}
if (CONTRIBUTOR_PLUGIN_NAME !== "") scanForContributorReferences(pluginRoot);

/** Directory and frontmatter names of every skill under `skillsDir`. */
function skillNames(skillsDir) {
  const names = new Set();
  if (!existsSync(skillsDir)) return names;
  for (const dir of readdirSync(skillsDir)) {
    if (dir.startsWith(".") || !statSync(join(skillsDir, dir)).isDirectory()) continue;
    names.add(dir);
    const skillFile = join(skillsDir, dir, "SKILL.md");
    if (!existsSync(skillFile)) continue;
    const name = /^name:\s*(\S+)\s*$/m.exec(frontmatter(skillFile))?.[1];
    if (name) names.add(name);
  }
  return names;
}

const userSkillsDir = join(pluginRoot, "skills");
for (const dir of existsSync(userSkillsDir) ? readdirSync(userSkillsDir) : []) {
  if (dir.startsWith(".")) continue;
  if (!USER_SKILLS.has(dir))
    fail(
      `skills/${dir}: not a user skill; the plugin ships only ${[...USER_SKILLS].join(", ")}, and skills for working on Agent Vox belong in .claude/skills/vox-dev/skills/`,
    );
}
const contributorNames = skillNames(join(CONTRIBUTOR_PLUGIN, "skills"));
for (const name of skillNames(userSkillsDir)) {
  if (contributorNames.has(name))
    fail(`skills: "${name}" is also a contributor skill in .claude/skills/vox-dev/skills/; give each its own name`);
}

// --- repo-level marketplace ----------------------------------------------------------------
const marketplace = readJson(join(repoRoot, ".claude-plugin", "marketplace.json"));
if (marketplace) {
  // The marketplace is what users install from, so it never offers the contributor plugin.
  for (const plugin of marketplace.plugins ?? []) {
    const source = typeof plugin.source === "string" ? plugin.source : JSON.stringify(plugin.source);
    if (CONTRIBUTOR_PLUGIN_NAME !== "" && plugin.name === CONTRIBUTOR_PLUGIN_NAME)
      fail("marketplace.json: lists vox-dev, the contributor plugin, which is never published");
    if (/(^|[/"])\.claude\//.test(String(source)))
      fail(`marketplace.json: ${plugin.name} has a source under .claude/ (${source}); contributor tooling is never published`);
  }
  if (marketplace.name !== "agentvox") fail("marketplace.json: name must be agentvox");
  if (typeof marketplace.owner?.name !== "string") fail("marketplace.json: owner.name is required");
  const entry = (marketplace.plugins ?? []).find((p) => p.name === manifest?.name);
  if (!entry) {
    fail(`marketplace.json: no plugin entry named ${manifest?.name}`);
  } else {
    if (!String(entry.source).startsWith("./"))
      fail("marketplace.json: relative source must start with ./");
    if (!existsSync(join(repoRoot, String(entry.source), ".claude-plugin", "plugin.json"))) {
      fail(`marketplace.json: source ${entry.source} does not contain .claude-plugin/plugin.json`);
    }
  }
}

if (problems.length > 0) {
  console.error(problems.map((p) => `- ${p}`).join("\n"));
  process.exit(1);
}
console.log("plugin files are valid");
