---
"@agtvox/plugin": patch
"agentvox": patch
---

Tell Claude to run `vox say` as the only command in its Bash call, with any value it needs fetched in an earlier call and written into the text. A command composed with `$(...)`, a variable assignment, `;`, `&&` or a pipe matches neither the `Bash(vox say:*)` rule nor the sandbox exclusion, so it waited at a permission prompt and the reply was never spoken.
