---
"agentvox": patch
---

The voice agent can no longer stop Claude or hang up just because it repeated something you said. When a reply arrives late, is cut off, or is offered again after a dropped call, the voice agent is sent your recent words along with it. If those words contained "Stopping Claude now" or "Hanging up" as a sentence of their own, the voice agent could read them back and the bridge would act on them. The phrase now reaches the voice agent as "[the stop phrase]" or "[the hang-up phrase]" instead, so if it repeats your words you may hear that name in place of the phrase. Your words are passed on unchanged when they hold neither phrase.
