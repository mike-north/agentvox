---
"agentvox": minor
"@agtvox/plugin": minor
---

Ask for a voice call from a session without a Call button. `vox ready` and the MCP `ready` tool bind an idle Agent Vox bridge to the asking session and open the companion page. If a call is already up or starting elsewhere, Ready names that session and leaves the call alone. Press Call on the page to start. If the binding changes while the browser is preparing the call, press Call again to confirm the session now shown. If the private socket is unreachable, Ready directs you to `vox doctor`.
