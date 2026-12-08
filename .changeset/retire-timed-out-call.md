---
"agentvox": patch
---

Retire a replaced call's reply token and held replies when its close wait expires, so late socket closure cannot let an old reply reach the new call.
