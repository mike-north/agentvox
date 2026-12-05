---
"agentvox": patch
---

`vox start` warns when the settings file still grants access to other users, including when a dotfiles symlink points to a file with loose permissions or a read-only volume prevents narrowing. The warning leaves out settings values.
