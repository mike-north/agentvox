---
"agentvox": patch
---

When you move a call to another Claude Code session, that session's next request no longer starts
with what you and the voice model said while the call served the previous session, and a later
call's catch-up no longer includes it either. A request you made just before the move is not
handed to the new session; the voice model tells you it may not have run and offers to send it
again.
