---
"agentvox": patch
---

A reply the voice service refuses during a call is now offered again straight away instead of about
ten seconds later. If you still don't hear it, the Claude Code session shows a "Not spoken" or
"Speech not confirmed" line, and a shell agent is told through `listen`. Before, a refused reply
could go missing with nothing shown.
