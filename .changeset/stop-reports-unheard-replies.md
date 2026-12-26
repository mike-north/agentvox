---
"agentvox": patch
---

`vox stop` now tells you when a shell agent's caller may have missed a reply. If a reply was still waiting for the call when you stopped, the bridge waits, within the same thirty seconds, for the voice model to say it, and prints "the caller may not have heard 1 reply" on stderr if it could not confirm that.
