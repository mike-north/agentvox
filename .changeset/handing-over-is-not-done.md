---
"agentvox": patch
---

The voice model no longer says work is finished before Claude reports it. Its acknowledgement is now about starting on the request ("On it", "Let me write that down"), not an outcome such as "done", "noted" or "locked in", including for decisions it hands to the terminal. Progress notes are marked as steps, Claude's own reply is relayed in the tense and certainty Claude used, and the voice model is now told when Claude's turn on a request has ended, so it can say truthfully whether the work is finished.
