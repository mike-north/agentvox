---
"agentvox": patch
---

`vox doctor` and the `doctor` tool now stop the private-socket health check at its deadline, even if the bridge keeps sending data. Oversized health responses are rejected before they can hold up the diagnostic.
