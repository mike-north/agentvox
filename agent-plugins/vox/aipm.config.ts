import { defineConfig } from "@ai-plugin-marketplace/core";

/**
 * Support envelope for the vox plugin: the hosts it ships native artifacts for. Claude Code only
 * for now. Supporting another host (e.g. `codex`, once Agent Vox has an adapter for it) means
 * adding its id here, authoring that host's manifest, and re-running `aipm build`.
 *
 * `version` is the plugin's release version and must match `.claude-plugin/plugin.json` and
 * `package.json`; `description` becomes the plugin's entry in the generated marketplace registry.
 */
export default defineConfig({
  version: "0.6.0",
  targets: ["claude"],
  description: "Voice front door for a coding session, with /vox:voice and user-typed /vox:link phone invitations",
});
