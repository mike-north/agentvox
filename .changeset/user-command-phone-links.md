---
"agentvox": minor
"@agtvox/plugin": minor
---

Type `/vox:link` in a session, including through Remote Control, to start the bridge if needed and get a single-use phone link without opening a laptop page. The command accepts only direct user input, leaves another session's active call alone, and explains that its link stays in conversation history, syncs to remote viewers and is visible to the model.

Claude is refused when it runs `vox link` or makes an explicit Bash mint request; type `/vox:link` yourself instead. Deliberately disguised same-user code can evade these checks, which do not authenticate local processes.
