---
"agentvox": patch
---

Asking an agent for a call right after a phone call ended no longer fails while that phone call's first status upload is still settling. The old phone only ever receives its own call's final state, never the session the bridge is bound to next, and a stalled status upload now gives up after 5 seconds.
