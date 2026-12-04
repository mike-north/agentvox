---
"agentvox": patch
---

Cancel a connecting laptop call when its page closes, or when the bridge finds the page's connection gone and it does not come back within 5 seconds, so a voice session that opens late is closed instead of staying live without a page. A page whose connection drops briefly while the call is connecting reconnects and still gets its call; if the call was ended meanwhile, the page is told to start it again.
