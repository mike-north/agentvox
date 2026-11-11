---
"agentvox": patch
---

The voice agent can no longer stop Claude or hang up just because it repeated something you said. When a reply arrives late, is cut off, or is offered again after a dropped call, the voice agent is sent your recent words along with it. If those words contained "Stopping Claude now" or "Hanging up" as a sentence of their own, the voice agent could read them back and the bridge would act on them. Now every time either phrase appears in those words, even mid-sentence, it reaches the voice agent as "[the stop phrase]" or "[the hang-up phrase]", and the voice agent is told never to say the phrase in its place. So if it repeats your words, you may hear that name: "I'm hanging up the laundry" comes back as "I'm [the hang-up phrase] the laundry". Your words are passed on unchanged when they hold neither phrase. Claude's spoken replies are also now refused when a symbol such as ™ sits between the words of either phrase, as they already were for other spellings.
