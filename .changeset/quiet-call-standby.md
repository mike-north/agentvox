---
"agentvox": minor
---

Quiet calls can enter standby after about 15 seconds to reduce idle inference cost.
Speak to wake the call and allow about a second for its first audio. If Claude is
still working on a pending voice delegation, the model stays active for the reply.
