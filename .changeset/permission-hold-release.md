---
"agentvox": patch
---

A permission prompt is only held for a voice answer while one can be given. With no call up, after the call ends or after a re-bind, the prompt goes straight to Claude's terminal. If you answer it in the terminal first, the voice agent stops offering the spoken approval. Hook requests whose body is not valid JSON are now acknowledged instead of failing with a 400 that Claude Code would report as a hook error.
