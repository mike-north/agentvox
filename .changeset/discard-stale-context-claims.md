---
"@agtvox/plugin": patch
---

Before saving delayed conversation context, the terminal plugin checks whether the bridge is still on the same binding. If it detects a rebind, it leaves the old context out.
