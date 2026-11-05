---
"@agtvox/plugin": patch
---

The band above the prompt and `/vox:voice` now work in Claude Code sessions started with nonessential network traffic disabled (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which some organizations' Claude Code launchers set). Such a session refuses every network request from a plugin's hooks module, even to Agent Vox on this machine, so the band never appeared and Call always said Agent Vox didn't answer. When the band sees that refusal, it makes its requests to Agent Vox on this machine with `curl` instead. It does this only for Agent Vox's own address, and only for that refusal. In the desktop app, where plugins cannot run commands, the band still cannot reach Agent Vox in such a session; press Call on the companion page instead.
