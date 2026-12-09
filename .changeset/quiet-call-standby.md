---
"agentvox": minor
"@agtvox/plugin": patch
---

Set `VOX_STANDBY=on` to lower call cost after 60 seconds of quiet. A short ding signals a
waiting note during standby, including a reply that finishes while the call is paused. Speak
to resume and hear it. If the call refuses the note, the page and terminal show that it
wasn't delivered. The page and call summary show what you saved or could have saved with
standby on.

A lost microphone shows a visible alert and plays a short disconnect tone.

A permission still pending when standby begins goes back to the terminal.
Speech that wakes a call cannot decide a permission from before the pause.
