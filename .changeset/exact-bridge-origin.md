---
"agentvox": minor
---

The bridge now accepts a browser request or WebSocket connection only from its own page (`http://127.0.0.1:<port>`), and only under the host name `127.0.0.1`. Pages served from other localhost ports, such as a development server, and requests addressed to `localhost` or `[::1]` are refused. Hooks, `vox` and the MCP server send no `Origin` and are unaffected.

Anything scripted against `localhost:7331` or a port forward to a different local port must now use `127.0.0.1` and the bridge's own port.
