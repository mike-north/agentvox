---
"agentvox": patch
---

Retrying a call command while it is still running reuses the original result, even when other
commands fill the bridge's cache. If every slot is busy, the bridge asks callers to try again.
