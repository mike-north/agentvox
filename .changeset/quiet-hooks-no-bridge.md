---
"@agtvox/plugin": minor
---

The vox plugin's hooks no longer show a hook error after every prompt and tool call when Agent Vox is not running. The hooks now run a small script (`bash` and `curl`) instead of Claude Code's built-in HTTP hook, so a missing bridge is silent; the status bar still says when Agent Vox isn't running. Each hook costs about 15 ms more for the extra process.
