---
"agentvox": patch
---

`vox doctor` and the MCP `doctor` tool now work against a bridge newer than the installed `vox`: they accept snapshot fields they do not know and name them (never their values), report the bridge's version, and say when it is newer and `vox` should be updated, instead of failing with "not a state snapshot".
