---
"agentvox": minor
---

Terminal commands now connect through a private socket. Before updating, run the installed version's `vox stop`, then update the server and plugin together. Agent Vox requires Claude Code 2.1.286 or later; Windows is unsupported.

Startup refuses an existing `~/.agentvox` that is writable by other users. Fix its permissions with `chmod 700 ~/.agentvox` before starting again.

For the CLI path with Claude Code's sandbox enabled, add `"excludedCommands": ["vox say *", "vox doctor"]` under `sandbox` and `"allow": ["Bash(vox say:*)"]` under `permissions` in user settings.
