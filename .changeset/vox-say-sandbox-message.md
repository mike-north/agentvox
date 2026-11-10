---
"agentvox": patch
---

`vox say` run from Claude Code's sandbox no longer tells Claude that Agent Vox is not running when the sandbox is what refused the connection. It says the sandbox is the likely cause and gives the fix (`"sandbox": {"excludedCommands": ["vox *"]}` in Claude Code settings, or the MCP tool). Outside the sandbox the message is unchanged.
