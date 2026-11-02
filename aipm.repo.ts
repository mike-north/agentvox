import { defineRepoConfig } from "@ai-plugin-marketplace/core";

/**
 * This repo is both the Agent Vox software (the bridge server under `packages/`) and an embedded
 * marketplace for the agent plugins that drive it. Plugin sources live under `agent-plugins/`,
 * one folder per plugin named after the plugin, so the marketplace stays out of the software's
 * package tree; any generated install bundles go to `agent-plugins/dist/`.
 *
 * @see https://github.com/ai-plugin-marketplace/tools/blob/main/docs/guides/embedded-marketplace.md
 */
export default defineRepoConfig({
  pluginsRoot: "agent-plugins",
  distDir: "agent-plugins/dist",
});
