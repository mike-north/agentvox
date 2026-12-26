---
description: Ring from this session so the person can pick up on the companion page
---

Run `vox ring` in this session, or use the `ring` tool if it is available. If the bridge is
unavailable, run `bash "${CLAUDE_PLUGIN_ROOT}/scripts/start-bridge.sh" "${CLAUDE_CODE_SESSION_ID:-}" "$PWD" --for-ring`
and retry the ring once. If the host does not provide a session ID, report that it could not
identify the invoking session. If the sandbox blocks private socket access or bridge startup,
report that restriction. Use the `ring` MCP tool if the bridge is already running, or tell the
person to start Agent Vox from their terminal. Relay the pickup instruction or the refusal.

Agent Vox requires Claude Code 2.1.286 or later.
