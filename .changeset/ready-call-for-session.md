---
"agentvox": minor
"@agtvox/plugin": minor
---

Ask for a voice call from a session without a Call button. `vox ready` and the MCP `ready` tool bind an idle Agent Vox bridge to the asking session and open the companion page. If a call is already up or starting elsewhere, Ready names that session and leaves the call alone. Press Call on the page to start. If the binding changes while the browser is preparing the call, press Call again to confirm the session now shown. If the private socket is unreachable, Ready directs you to `vox doctor`.

Ready opens a fresh page if the existing tabs are from before the upgrade or show a call has ended or moved to a phone. If you press Call in a pre-upgrade tab, it asks you to reload the page.

Call becomes available once the page knows which session it will reach. Ready returns independently of the browser opener. If the tab search times out, Ready cancels it and opens a fresh page. If an earlier session choice holds the queue past the deadline or the requested inbox has disappeared, Ready reports the refusal promptly.
