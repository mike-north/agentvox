---
"agentvox": patch
---

The companion page no longer starts a call just because it was opened with `?autostart=1`. A local page starts a call only for a placement the bridge is waiting on (pressing Call or running `/vox:voice`), so a stale bookmark or a link from another site cannot open the microphone. Phone links are unchanged.
