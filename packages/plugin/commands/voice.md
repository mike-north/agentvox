---
description: Start the voice bridge for this session and open the voice companion page
allowed-tools: Bash(bash *voice-start.sh*)
disable-model-invocation: true
---

Start voice for this Claude Code session.

Run exactly this command with the Bash tool, without changing it:

```bash
bash "${CLAUDE_PLUGIN_ROOT}/scripts/voice-start.sh"
```

It starts the voice-claude server in the background if it is not already running (or re-binds the
running one to this session) and opens the companion page in the browser.

If the command succeeds, reply with one line only: voice is live, and Mike's spoken requests will
arrive here as messages tagged `[voice-claude · delegation …]`. If it fails, say in one line why,
quoting its error. Do not call `say` for this reply.
