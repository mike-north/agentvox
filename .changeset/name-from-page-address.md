---
"agentvox": minor
---

The voice agent now calls you by the name in the companion page's address (`?user=<name>`), per call, and says "the user" when there is none; the built-in default name is gone. `vox start --user <name>` and `VOX_USER_NAME` now only add `?user=<name>` to the page `vox start` opens, and a phone link minted from a named page addresses the same person. If you relied on the old default, pass `--user` or set `VOX_USER_NAME`.
