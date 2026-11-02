import { defineWorkspace } from "@ai-plugin-marketplace/core";

/**
 * Metadata for this repo's embedded marketplace, `agentvox`. Its presence makes `aipm build`
 * generate the repo-root registry of every host a plugin declares (today only Claude Code's
 * `.claude-plugin/marketplace.json`) from this metadata plus the plugins it discovers, so those
 * registries are generated artifacts rather than hand-edited files.
 */
export default defineWorkspace({
  marketplace: {
    name: "agentvox",
    owner: { name: "Mike North" },
    description: "Agent Vox: a voice front door for a running coding-agent session",
  },
});
