---
"agentvox": minor
---

New command `vox stop` stops the running bridge: it asks the bridge to exit and waits until its port is closed. It refuses while a call is up, starting or placed; `vox stop --hang-up` ends the call first and then stops. If no bridge is running it says so and succeeds. Use it instead of killing whatever listens on the bridge's port, which also ends every Claude Code session connected to it.
