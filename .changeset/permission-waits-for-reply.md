---
"agentvox": patch
---

A permission request that arrives while the voice agent is speaking one of Claude's replies no longer cuts the reply off. The voice agent finishes the reply, then asks the permission question; the wait is at most about 20 seconds, and the terminal dialog still shows at once, so you can answer there first. If the question still cuts into the reply (at the 20 second limit, or at a pause the voice agent takes mid-reply), the reply is offered again, whole, once, before Claude's next reply; a reply you talked over yourself is not. Only the question counts as cutting a reply: a reply the voice agent tells in fewer words than Claude wrote is heard, as before. The cost: a permission request that arrives while the voice agent is telling a reply in fewer words can make the bridge take the shortened reply for a cut one and offer it again. In the logged calls a permission request came during about 1 reply in 70, and none of those would have been told twice.
