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

It starts the Agent Vox bridge in the background if it is not already running (or re-binds the
running one to this session) and opens the companion page in the browser. When `VOX_USER_NAME` is
set, the page it opens names that user (`?user=<name>`), so the voice agent addresses them by it.

If the command succeeds, reply with one line only: voice is live, and the user's spoken requests will
arrive here as messages tagged `[agentvox · request …]`. If it fails, say in one line why,
quoting its error. Do not call `say` for this reply.
