---
"agentvox": minor
---

Hand each spoken-reply outcome to the bound session's updated vox plugin on its next poll, so the reply can appear in chat. The bridge keeps an uncollected outcome in memory for at most three seconds, hands it over once and then drops it; nothing is written to disk or sent to another session.
