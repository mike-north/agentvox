---
"agentvox": patch
---

The bridge now refuses every request a browser page on another site sends, hook endpoints included (they previously accepted a cross-site `text/plain` post), and caps request bodies at 8 MiB so no caller can make it buffer an unbounded upload.
