---
"@agtvox/plugin": minor
---

The plugin now connects through a private socket and requires Claude Code 2.1.286 or later. Before updating, run the installed version's `vox stop`, then update the plugin and server together. Windows is unsupported.

For the CLI path with Claude Code's sandbox enabled, add `"excludedCommands": ["vox say *", "vox doctor"]` under `sandbox` and `"allow": ["Bash(vox say:*)"]` under `permissions` in user settings.
