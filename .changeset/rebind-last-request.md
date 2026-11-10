---
"agentvox": patch
---

Moving a call to another session no longer opens the new call with a false warning. When a call ended while Claude was still working on a spoken request in one session, and you then pressed Call in another session, that session's band read "Claude didn't receive your last request" before you had said anything, though Claude had the request and kept working on it. A newly bound session now starts with no last request, so the band shows nothing about the other session's work. A request Claude had already taken up is no longer called "not received" when the call moves on: the voice model is told quietly that it carries on in the other session's terminal, instead of being asked to tell you it may not have run and to offer to send it again. A request that had not reached Claude when the call moved is still withdrawn, and if the call is still up the voice model still tells you it may not have run; the new session's band no longer shows it either way.
