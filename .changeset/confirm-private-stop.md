---
"agentvox": patch
---

`vox stop` now reports an error when its private socket cannot prove that the bridge stopped, including when an older TCP-only bridge may still be running.
