---
"agentvox": patch
---

The event log now says more about a call that dropped. When the bridge's connection to GPT-Live closes without GPT-Live ending the session, the call-ended entry records the close code, the close reason (at most 123 bytes), how many messages were still unsent and how long the call had been quiet. The companion page on the laptop also reports each change of its voice connection's state (at most 100 are logged per call), so a dropped call's log shows both ends. Nothing about how a call behaves or what the page shows changes.
