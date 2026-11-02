---
"agentvox": patch
---

The bridge log now dates every line with the full UTC instant and records each hop of a spoken request: how long the handover took, whether the request was offered to the session's plugin or posted to its inbox socket (with the bytes the socket accepted), when the plugin attached and claimed it, which report confirmed it entered the session and how long after the handover, each confirmation window renewed while the session was mid-turn, refusals, withdrawals, and confirmations that arrived after the bridge gave up. It also records every note and spoken reply sent to the voice model, the tools Claude used, whether its turn ended with or without a spoken summary, permission requests and their expiry, a delegation superseded or left open when the call ended, voice session start-up timing, the first hook from the bound session, and pages connecting to and leaving the event stream.
