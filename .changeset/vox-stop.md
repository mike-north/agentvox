---
"agentvox": minor
---

New command `vox stop` stops the running bridge: it asks the bridge to exit and waits until its port is closed. It refuses while a call is up, starting, placed or ending; `vox stop --hang-up` ends the call first and then stops. If no bridge is running it says so and succeeds. Inside Claude Code's sandbox a refused connection is not taken to mean "not running": `vox stop` exits 1 and says the sandbox is the likely cause, so run it from your own terminal. Once a stop is agreed the bridge refuses new calls ("The bridge is stopping."), so pressing Call in that short window is refused instead of bringing up a call the exit would cut; a phone that opens its link then is told "Agent Vox on the laptop is stopping" and the laptop's call is not moved to it. Use `vox stop` instead of killing whatever listens on the bridge's port, which also ends every Claude Code session connected to it.
