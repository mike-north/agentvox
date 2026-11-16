---
description: Call from this session (the same as the band's Call button)
disable-model-invocation: true
---

The agentvox plugin's hooks module answers `/agentvox:vox` itself, so this text is read only when that
module did not load in this session. Do not run any command. Reply in one line, without calling
`say`: the Agent Vox band is not loaded in this session, so `/agentvox:vox` cannot place a call;
updating Claude Code or reinstalling the agentvox plugin usually fixes it.

Agent Vox requires Claude Code 2.1.286 or later.
