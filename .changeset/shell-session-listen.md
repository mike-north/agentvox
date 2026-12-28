---
"agentvox": minor
---

The MCP `listen` tool is offered only when `vox mcp` starts with a nonempty `VOX_SESSION`, so Claude Code sessions no longer see a tool they cannot use. Set `VOX_SESSION` for shell-session MCP hosts, or use `vox listen --session <id>` on the command line.
