---
"agentvox": patch
---

A voiced Claude Code session resumed with `claude --resume` can reconnect through its new message socket without restarting the bridge. Only the bound session is followed; a session that has ended still shows as disconnected after a lookup, including when its replacement socket disappears during reconnection.
