---
"agentvox": patch
---

`vox ready` and the MCP `ready` tool no longer fail when the browser opener cannot be started (for example inside Claude Code's Bash sandbox, where `open` is refused). The call is still readied, and the page address is given as before.
