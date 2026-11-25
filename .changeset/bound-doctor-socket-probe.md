---
"agentvox": patch
---

The bridge health check used by `vox doctor` and the MCP `doctor` tool now times out after five seconds, even if the socket keeps sending data. It also rejects health responses larger than 64 KiB.
