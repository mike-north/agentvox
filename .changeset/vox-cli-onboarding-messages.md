---
"agentvox": patch
---

`vox say --help` and `vox mcp --help` now print help instead of speaking "--help" or starting the server, and `vox say` rejects unknown options (use `--` before text that starts with a dash). When no bridge is running, `vox say` and the `say` tool name the port they tried and the `/vox:voice` command. `vox start` explains that it needs a running Claude Code session and how to start one, instead of only suggesting `--session`. `vox mcp --help` shows how to register the server for another port, and `vox start --help` notes that the plugin's hooks report only to port 7331.
