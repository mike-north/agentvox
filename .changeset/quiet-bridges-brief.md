---
"agentvox": patch
---

Brief each new call, including a move to the phone, on your latest spoken request, recent spoken reports and whether a permission is waiting. Ask what you asked for or what was just reported and get an answer from that context. Questions that need a fresh check still go to the terminal.

Prompts you type, tool steps and terminal replies stay out of the brief by default. Set `VOX_BRIEF_TERMINAL_WORK=on` to include excerpts of them, which are sent to OpenAI at the start of each call.
