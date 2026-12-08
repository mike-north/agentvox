---
"agentvox": minor
---

Set `VOX_STANDBY=on` to lower call cost after 60 seconds of quiet. A short ding signals a waiting note during standby. Speak to resume and hear it. The page and call summary show what you saved or could have saved with standby on. A lost microphone now shows a visible alert and plays a short disconnect tone.
Speak to wake the call and allow about a second for its first audio. If Claude is
still working on a pending voice delegation, the model stays active for the reply.
Replies sent during standby get a chance to be heard when the call wakes. Replies
sent while the call was active can still be marked unheard after it goes quiet.

A permission still pending when standby begins goes back to the terminal.
Speech that wakes a call cannot decide a permission from before the pause.
