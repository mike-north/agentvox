---
"agentvox": patch
---

`vox say` now checks its text against the `say` tool's schema before sending it, so over-long text is refused (exit status 2, "say text is N characters; the limit is 400") even when no bridge is running, exactly as the MCP tool refuses it. Both count the limit in Unicode code points and give the same wording, and the bridge no longer answers with raw validation text. `vox say --unknown` shows the say usage, `vox say --help` says the no-argument form reads stdin until end of file, and `vox probe --help` has its own page saying what probe posts, that it needs a running session, and what it prints.
