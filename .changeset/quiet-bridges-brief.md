---
"agentvox": minor
---

Each new call, including a move to the phone, now starts with a short brief of your work, which the bridge sends to OpenAI. It holds an excerpt of your latest spoken request, up to three recent spoken reports with a possible question from them, and whether a permission is waiting. Ask what you asked for or what was just reported and get an answer from that context. Questions that need a fresh check still go to the terminal.

Text you type, tool steps and terminal replies stay out of the brief by default. Set `VOX_BRIEF_TERMINAL_WORK=on` to send OpenAI excerpts of your latest typed prompt, the last tool step (which can name a command, file or search) and a question from the terminal's last reply, plus whether the session was busy or idle. Recognized credentials are redacted, but other sensitive words in those excerpts can reach OpenAI.

Spoken permission questions now hide recognized credentials in a command and keep the rest of it. When the bridge can't separate the two, the question says that command text was hidden.
