---
"agentvox": patch
"@agtvox/plugin": patch
---

`vox ready` and the MCP `ready` tool now replace a running bridge that is older than `vox` and has no call, so after an upgrade the user no longer has to stop and start Agent Vox themselves before a call can be readied. A bridge that is carrying a call is left alone.
