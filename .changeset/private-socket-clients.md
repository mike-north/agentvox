---
"agentvox": patch
"@agtvox/plugin": patch
---

`vox`, the MCP tools, the Claude Code hooks and the status band now check that `~/.agentvox` and `~/.agentvox/run` are yours and private before they connect to the bridge, as the bridge does when it starts. If another account could have put a socket there, they send nothing and act as if Agent Vox is not running, and `vox doctor` names the folder and the `chmod 700` that fixes it.
