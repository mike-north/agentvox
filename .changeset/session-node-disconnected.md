---
"agentvox": minor
---

The companion page's session icon now turns to a warning that reads "disconnected" when the bound Claude Code session exits, instead of staying "connected" until the bridge restarts, and the thinking wheel stops turning for a session that is gone. The bridge rechecks the bound session every few seconds and reports it as `sessionReachable` in `/api/state` and the page's status events.
