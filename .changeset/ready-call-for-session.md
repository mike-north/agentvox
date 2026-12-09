---
"agentvox": minor
"@agtvox/plugin": minor
---

Claude can now get a voice call ready for its own session when you ask for one where there is no Call button, such as a Claude project thread running on your machine. `vox ready` and the MCP `ready` tool bind Agent Vox to that session when no call is up or starting anywhere, and open the companion page; the call starts only when you press Call. If a call is up or starting in another session, nothing changes and the answer names it. This lets an agent move an idle binding away from another session that has no call. The plugin adds a `ready-call` skill telling Claude to use it only when you ask.
