import { defineConfig } from "@ai-plugin-marketplace/core";

/**
 * Support envelope for the agentvox plugin: Claude Code, Codex installation, and the Open Plugins discovery format.
 * The bridge itself currently binds only Claude Code sessions. Supporting another host requires
 * an adapter and its own manifest.
 *
 * `version` is the plugin's release version and must match `.claude-plugin/plugin.json`,
 * `.plugin/plugin.json`, `.codex-plugin/plugin.json`, and `package.json`; `description` becomes the plugin's entry in the generated marketplace registry.
 */
export default defineConfig({
  version: "0.6.0",
  targets: ["claude", "codex", "open-plugins"],
  description: "Voice front door for a coding session, with /vox, /agentvox:link phone invitations and /agentvox:vox-feedback reports",
});
