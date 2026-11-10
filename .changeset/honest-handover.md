---
"agentvox": patch
---

The voice agent no longer describes how requests reach Claude beyond what the bridge tells it. Asked whether it passes things on right away while Claude is busy, it now says the request is queued behind work in progress, instead of claiming that every turn goes through as it comes in. A request spoken while Claude runs a turn typed in the terminal is now reported as queued, not as being worked on.
