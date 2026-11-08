---
"agentvox": patch
---

The companion page no longer flags the Claude session as a problem at the start of a call. Hooks
fire only when Claude does something, so none arriving before you have asked anything is normal:
the session now reads as connected, and the page warns only when a spoken request fails to reach a
session the bridge has never heard from.
