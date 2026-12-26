---
"agentvox": patch
---

`vox ready` and the MCP `ready` tool no longer fail when the system refuses to start the browser opener. The call is still readied, and the answer says the page could not be opened and gives its address. `vox start` and rings also carry on when the opener is refused.
