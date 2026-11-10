---
"agentvox": minor
---

The bridge now also listens on a private socket, `~/.agentvox/run/<port>.sock`, in a directory only you can enter, alongside its usual port. Nothing you do changes: every command and the page still use the port. `vox doctor` and the `doctor` tool name both listeners. The bridge now refuses to start, saying why, when `~/.agentvox/run` is not yours and private (`chmod 700 ~/.agentvox/run` fixes it), when the socket path in your home folder is too long for the system, when another Agent Vox already holds that port's socket, or when it can't tell whether one does (it then leaves the socket file alone). On Windows there is no socket, and `vox doctor` says Windows is not supported.
