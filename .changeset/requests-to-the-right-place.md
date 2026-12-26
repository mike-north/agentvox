---
"agentvox": patch
---

Spoken requests go where they were meant to. When the end of a request is transcribed only after the request was sent, those words are passed on marked as part of it instead of as a second request, and the voice model is told they are missing. When a call drops while a request is still being captured, the request is sent with only that call's words, never the next call's. A trigger phrase the voice model quotes or says as a question ("Hanging up?") no longer hangs up, stops the work or settles a permission.
