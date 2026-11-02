---
"@agtvox/plugin": minor
---

While the bridge is bound to this session, the plugin now picks up spoken requests and submits each one as your turn, so a request starts work even when the session is idle, in the desktop app as well as the terminal. A new UserPromptSubmit hook tells the bridge when a spoken request entered the session. If the engine refuses a request, the plugin reports it, and the voice agent tells you instead of waiting.
