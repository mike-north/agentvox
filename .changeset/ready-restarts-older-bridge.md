---
"agentvox": minor
"@agtvox/plugin": patch
---

`vox ready` and the MCP `ready` tool restart a running bridge that is older than `vox` when no call is up, instead of asking the user to run `vox stop` and `vox start`. A bridge with a call up is left alone. `vox` and `vox doctor` now say when `vox`'s build is older than its package. The plugin's `ready-call` skill names Agent Vox and plain requests such as "call me" and "talk to me", so it is chosen over other voice skills.
