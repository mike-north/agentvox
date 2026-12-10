---
"agentvox": patch
"@agtvox/plugin": patch
---

`vox session start` now says why its bridge did not start instead of only that it did not. When a sandbox, such as a coding agent's, refuses the bridge its `~/.agentvox` folder or its loopback port, the bridge (and `vox session start`) names what was refused and what to allow. The `voice-shell-session` skill and the shell-agent guide show the Codex sandbox settings that let a voice session start.
