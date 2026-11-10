---
"agentvox": patch
---

A spoken request no longer loses its last word to the next one, and no word you say is dropped
from both: when the voice model hands a request over mid-word, the bridge waits for you to finish
(at most 1.5 s), and when it hands the same words over twice in one breath, Claude gets them once.
A reply Claude wrote before it heard your newer request reaches the voice model marked as possibly
out of date, so it says only what still applies. A reply the voice model accepted while you were
talking but never said is offered to it once more after you stop, unless Claude has sent a newer
reply for that request since.
