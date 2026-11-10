---
"agentvox": patch
---

A permission request that arrives while the voice agent is speaking one of Claude's replies no longer cuts the reply off. The voice agent finishes the reply, then asks the permission question; the wait is at most about 20 seconds, and the terminal dialog still shows at once, so you can answer there first. A reply the voice agent is still cut off in (by the question, at the 20 second limit or at a pause it takes for the reply's end) is offered again, whole, once, before Claude's next reply; a reply you talk over yourself while it is being spoken is not.
