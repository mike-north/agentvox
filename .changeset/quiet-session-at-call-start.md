---
"agentvox": patch
---

The companion page no longer flags the Claude session as a problem at the start of a call. Hooks
fire only when Claude does something, so none arriving before you have asked anything is normal:
the session now reads as connected. The page still warns at once when the session can no longer be
reached, and warns that it has never been heard from once it has taken up a spoken request, or a
request failed to reach it, with no hook ever arriving.
