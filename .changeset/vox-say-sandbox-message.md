---
"agentvox": patch
---

`vox say` run from Claude Code's sandbox no longer tells Claude that Agent Vox is not running when the sandbox is what refused the connection. It says the sandbox is the likely cause and gives the fix (`"sandbox": {"excludedCommands": ["vox say *", "vox doctor"]}` with the `Bash(vox say:*)` and `Bash(vox doctor:*)` allow rules in Claude Code user settings, which covers only a bare `vox say "<text>"` command, or the MCP tool). Outside the sandbox the message is unchanged.

`vox doctor` and the MCP `doctor` tool now say when Claude Code's sandbox is on for the command (it can refuse the connection to a running bridge; when it could not connect, its first line says the sandbox is the likely cause rather than that the bridge is not running) and when `curl` is missing from the command's `PATH`.
