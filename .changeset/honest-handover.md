---
"agentvox": patch
---

The voice agent no longer describes how requests reach Claude beyond what the bridge tells it. When a request has to wait behind work in progress, it acknowledges it with one short line in the first person, such as "I'll get to that once I've finished what I'm on", in place of its usual acknowledgement. Asked whether it passes things on right away, it says it is still on earlier work and will start the request once that is done, instead of claiming that every turn goes through as it comes in. A request spoken while Claude runs a turn typed in the terminal is now treated as queued, a request spoken while only a subagent is still at work after the turn ended is no longer treated as queued, and once a queued request starts the voice agent knows it is no longer waiting.
