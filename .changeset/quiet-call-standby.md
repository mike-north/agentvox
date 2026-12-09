---
"agentvox": minor
"@agtvox/plugin": patch
---

Set `VOX_STANDBY=on` to lower call cost after 60 seconds of quiet. A short ding signals a
waiting note during standby, including a reply that finishes while the call is paused. Speak
to resume. The page keeps the reply waiting until the call transcript confirms it or the
bridge reports that speech couldn't be confirmed. The updated Claude Code plugin also shows
that notice in the terminal. The page and call summary show what you saved or could have saved with
standby on.

The current page shows a visible alert and plays a short disconnect tone when the microphone
disconnects. Compatible older pages use the spoken warning.

A permission still pending when standby begins goes back to the terminal.
Speech that wakes a call cannot decide a permission from before the pause.
