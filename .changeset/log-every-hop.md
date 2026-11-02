---
"agentvox": patch
---

The bridge log now dates every line with the full UTC instant and records each hop of a spoken request: how long the inbox post took and how many bytes the session's socket accepted, every note and spoken reply sent to the voice model, the tools Claude used, whether its turn ended with or without a spoken summary, permission requests and their expiry, a delegation superseded or left open when the call ended, voice session start-up timing, the first hook from the bound session, and pages connecting to and leaving the event stream.
