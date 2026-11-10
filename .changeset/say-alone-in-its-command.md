---
"@agtvox/plugin": patch
"agentvox": patch
---

Tell Claude to run `vox say` as the only command in its Bash call, with any value it needs fetched in an earlier call and written into the text. A command composed with other parts waits at a permission prompt, and the reply is never spoken, when any other part of it is not allowed (an `echo $b`, a `VOX_PORT=` prefix); with Claude Code's sandbox on, a composed command also stays sandboxed and cannot reach the bridge.
