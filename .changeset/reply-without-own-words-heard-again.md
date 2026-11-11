---
"agentvox": patch
---

A spoken reply made only of words the user had just said, such as "CI passed on the branch." after "push the branch" and "did CI pass too?", is now offered to the voice model a second time when nothing it says afterwards can be told apart from the user's own words. Before, a restatement of the question could count as the reply being heard, so the reply was never offered again. In this rare case the reply may now be heard twice instead of never.
