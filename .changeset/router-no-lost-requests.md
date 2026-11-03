---
"agentvox": patch
---

The bridge no longer loses or misreports spoken requests in several edge cases. A spoken reply from Claude's previous turn no longer counts as proof that a new request arrived, a request the session takes up within a second of being handed over is no longer reported as lost, and after an interrupt, a re-bind or a session that exits, an unconfirmed request is reported lost instead of waiting forever. Stopping Claude by voice withdraws a request it has not picked up yet, and an empty delegation no longer leaves Claude shown as working.
