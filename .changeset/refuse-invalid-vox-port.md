---
"agentvox": minor
"@agtvox/plugin": minor
---

A `VOX_PORT` that is set to something other than a port is now refused instead of silently replaced by the default port 7331. Falling back could send a spoken reply (or start or reuse a bridge) on the default port, which may be carrying a live call, when you meant another port and mistyped it. `vox say`, the `say` and `doctor` MCP tools, `vox link`, `vox doctor` and the plugin's bridge start now print the same message, saying whether the value is empty, has characters other than digits or is outside 1 to 65535, exit non-zero (the tools return an error) and do nothing else. **Migration:** if `VOX_PORT` is set in your shell, in Claude Code's environment or in your MCP registration, make sure it is a whole number from 1 to 65535, or unset it to use 7331. Only a variable that is unset means 7331: an empty `VOX_PORT=` (for example `VOX_PORT=` left in a shell profile or an MCP registration) is set but names no port, so it is refused with "VOX_PORT is empty".
