---
"@agtvox/plugin": patch
---

Retry the call-start reply token handoff when the session fails to store the complete hidden message. Spoken replies can then use the current call's token as soon as the handoff succeeds.
