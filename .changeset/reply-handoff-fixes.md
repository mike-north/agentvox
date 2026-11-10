---
"agentvox": patch
---

A spoken request no longer loses its last word to the next one, and no word you say is dropped
from both or handed over twice: when the voice model hands a request over mid-word, the bridge waits for you to finish
(at most 1.5 s), and when it hands the same words over twice in one breath, Claude gets them once.
A request handed over before its words reach the bridge waits for them the same way, so it reaches
Claude with your words rather than being taken for the request already running; if no words
arrive, the voice model asks you to say it again.
A reply Claude wrote before it heard your newer request reaches the voice model marked as possibly
out of date, so it says only what still applies. A reply the voice model accepted while you were
talking but never said is offered to it once more after you stop, unless Claude has sent a newer
reply for that request since.
