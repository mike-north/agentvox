---
"agentvox": patch
---

When the bridge stops, it now stops any command it still has running, such as a `claude agents` session lookup, and waits for it to exit. Nothing the bridge started keeps running, or writes your Claude Code state, after the bridge has gone.
