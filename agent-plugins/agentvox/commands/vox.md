---
description: Ring from this session so the person can pick up on the companion page
---

Run `bash "${CLAUDE_PLUGIN_ROOT}/scripts/start-bridge.sh" --ring "${CLAUDE_CODE_SESSION_ID:-}" "$PWD"`
in Bash. Pass the invoking session's ID from the environment as shown. If the host does not
provide it, tell the person that this host did not identify the session, so the ring could not
start. Relay the page address and pickup instruction on success, or the command's reason on
failure.

Agent Vox requires Claude Code 2.1.286 or later.
