---
"agentvox": patch
---

When a permission is answered in Claude Code's terminal before anyone answers it by voice, the voice now stops offering the approval phrase as soon as the approved call runs. Before, it kept offering the phrase until the 60-second hold ran out, because Claude Code keeps the permission hook open after a terminal answer.
