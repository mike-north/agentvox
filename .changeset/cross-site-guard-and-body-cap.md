---
"agentvox": patch
---

The bridge now refuses every request a browser page on another site sends, hook endpoints included (they previously accepted a cross-site `text/plain` post), and caps request bodies at 8 MiB so no caller can make it buffer an unbounded upload. A body over the cap is discarded as it arrives and answered with 413, except on the hook endpoints, which acknowledge it with `{}` as they do any payload they cannot use, so an oversized hook payload is logged and lost rather than surfaced to the session as an error.
