// Validates the plugin's static files: JSON syntax and the structural rules Claude Code relies on.
// Exits non-zero with a list of problems. Run via `pnpm check` in this package.
//
// Schema references:
//   https://code.claude.com/docs/en/plugins/components  (plugin layout, hooks/hooks.json)
//   https://code.claude.com/docs/en/hooks               (hook fields)
//   https://code.claude.com/docs/en/plugins/create-marketplace (marketplace.json)
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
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
// `/vox:voice` is named by this file and answered by the hooks module's `command.run` hook, so it
// spends no model turn. A registered command cannot take the name (`voice` is a built-in's, and a
// registered name has no `vox:` prefix). The file is only a fallback for a session where the
// module did not load, so it must run nothing.
const voicePath = join(pluginRoot, "commands", "voice.md");
if (!existsSync(voicePath)) fail("commands/voice.md is missing (it names /vox:voice)");
else {
  const voice = readFileSync(voicePath, "utf8");
  if (!/^disable-model-invocation:\s*true\s*$/m.test(frontmatter(voicePath)))
    fail("commands/voice.md: frontmatter must set `disable-model-invocation: true`");
  if (/allowed-tools|```/.test(voice))
    fail("commands/voice.md must run nothing (no allowed-tools, no command block)");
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
  fail("scripts/start-bridge.sh is missing (run by Call and /vox:voice when no bridge answers)");
} else {
  // The start script only starts a bridge; the band sends every command. Neither a command route
  // nor a retired control route belongs in it.
  const starter = readFileSync(startBridgePath, "utf8");
  for (const route of ["/api/surface/commands", "/api/bind", "/api/page/focus"]) {
    if (starter.includes(route)) fail(`scripts/start-bridge.sh must not use ${route}`);
  }
}

// --- repo-level marketplace ----------------------------------------------------------------
const marketplace = readJson(join(repoRoot, ".claude-plugin", "marketplace.json"));
if (marketplace) {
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
