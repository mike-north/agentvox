---
"agentvox": minor
"@agtvox/plugin": patch
---

The companion page now shows what the call is doing. When GPT-Live puts the call in standby, the
visual dims and the status line reads "Standby · speak to wake", on the laptop and on a phone
carrying the call. While Claude holds a permission question, the core ring turns red and the status
line reads "Claude is asking permission". A small "details" toggle under the controls lists the
call's phase, media, standby state and how long it has lasted, requests in flight, whether a
permission is pending, mute, the bound session and missing bridge features. The page remembers
whether the toggle was open.

The agentvox plugin's status bar now accepts the bridge's new call fields.
