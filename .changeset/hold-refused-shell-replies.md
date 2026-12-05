---
"agentvox": minor
"@agtvox/contracts": minor
---

Hold a shell reply the call keeps refusing and speak it to that same call once it can, so the queue no longer stalls behind it. A refusal that lasts a delivery lease now settles with the new `held-for-call` say outcome. Session end and graceful stop speak held replies and a held end notice when the call can take them, and `vox session end` says when the caller has not been told yet.
