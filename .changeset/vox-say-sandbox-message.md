---
"agentvox": patch
---

`vox say` run from Claude Code's sandbox no longer tells Claude that Agent Vox is not running when the sandbox is what refused the connection. It says the sandbox is the likely cause and gives the fix (`"sandbox": {"excludedCommands": ["vox *"]}` in Claude Code settings, or the MCP tool). Outside the sandbox the message is unchanged.

`vox doctor` and the MCP `doctor` tool now say when Claude Code's sandbox is on for the command (it can refuse the connection to a running bridge) and when `curl` is missing from the `PATH`, so the plugin's hooks and `vox say` can not reach the bridge.
