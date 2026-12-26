---
"agentvox": patch
---

`vox stop` now waits at most thirty seconds in all for a shell agent's caller to hear the closing notice. Time spent waiting for a call whose connection is briefly refusing speech comes out of those thirty seconds instead of being added to them, so the longest stop goes from about 57 seconds back to about 45.
