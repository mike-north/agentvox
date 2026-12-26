---
"agentvox": minor
---

The companion page now shows what the call is doing. With standby on (`VOX_STANDBY=on`), the visual
dims while the call is paused and the status line reads "Standby · speak to resume", on the laptop
and on a phone carrying the call. While Claude holds a permission question, the core ring turns red
and the status line reads "Claude is asking permission". While a phone is taking the call over, the
laptop page reads "Moving to your phone…" until the phone has it, or goes back to listening if the
phone cannot start. A small "details" toggle under the controls lists the call's phase, media,
whether the voice model is paused and for how long, requests in flight, whether a permission is
pending, mute, the bound session and missing bridge features. The page remembers whether the toggle
was open.
