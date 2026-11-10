---
"@agtvox/plugin": minor
---

The band names the session a request was lost in, and no longer calls a request "not received" when its session died mid-turn. After you move a call from a session that had not yet received your last request, the new session's band reads "Claude didn't receive your last request in <that session>". When the session's process went away while Claude was working on your request, the band reads "Your last request may not have finished". Both need a bridge of the same release.
