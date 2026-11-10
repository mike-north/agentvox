---
"@agtvox/plugin": minor
---

The band says where your last request went after you move a call, and no longer calls a request "not received" when its session died mid-turn.

- **The move withdrew the request from the first session.** The new session's band reads "Claude didn't receive your last request in <that session>".
- **The request was already handed to that session.** The band says plainly, with no warning: "Your last request is still with <that session>: Claude picks it up there after its current work".
- **The session's process went away while Claude was working on your request.** The band reads "Your last request may not have finished".

**Breaking: update the plugin and the `agentvox` bridge together.** This band reads the bridge state's new `agent.movedFrom` field and `unfinished` ending. An older band cannot read the new bridge's state. This band still reads an older bridge, but shows none of these without the new one.
