---
"agentvox": minor
---

Quiet calls can enter standby after about 15 seconds to reduce idle inference cost.
Speak to wake the call and allow about a second for its first audio. If Claude is
still working on a pending voice delegation, the model stays active for the reply.
Replies sent during standby get a chance to be heard when the call wakes. Replies
sent while the call was active can still be marked unheard after it goes quiet.

A permission still pending when standby begins goes back to the terminal. A
spoken decision requires a transcript of the completed question before the
user answers. Speech that wakes a call cannot decide a permission from before
the pause.
