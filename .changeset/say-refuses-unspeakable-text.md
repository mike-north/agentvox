---
"agentvox": patch
---

A reply the voice model cannot take in one piece is now refused when Claude sends it, with a message telling Claude to shorten it or keep the detail in the terminal. Before, text that is long in tokens but short in characters (a run of digits or punctuation, or long non-English or emoji text) was reported as sent and then silently dropped, so you heard nothing. Ordinary English up to 900 characters is unaffected.
