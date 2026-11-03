---
"agentvox": patch
---

The bridge now speaks only for the session it is bound to. A `say` from any other Claude Code session on the machine is no longer read into your call; the MCP tool and `vox say` both answer that session with a "Not spoken" result instead (exit status 0, not an error). When the bridge could not learn the bound session's id, it adopts one only from a hook in that session's working directory, so an unrelated session elsewhere can no longer take over the call's narration and permission prompts. Starting a second call while the first is still connecting (a reloaded page, two tabs, a phone link) no longer leaves the first GPT-Live session running in the background: the later start replaces it.
