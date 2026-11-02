---
"agentvox": minor
---

Spoken requests now reach a session that is sitting idle, including in the Claude Code desktop app, and are never lost without anyone hearing about it. When the vox plugin is polling, the bridge hands each request to the plugin through the new `/api/requests/claim`, `/api/requests/delivered` and `/api/requests/dropped` routes, instead of posting it to the inbox socket. Each request travels by exactly one path. The bridge also listens on `/hooks/user-prompt-submit` to confirm that a request entered the session. If no confirmation comes within ten seconds of idle time, the voice agent tells you the request was not received and offers to try again.
