---
"agentvox": minor
---

`vox stop` now exits 1 when it cannot confirm that the bridge stopped, including when the private socket is missing or refuses the connection. Scripts that relied on a successful no-op should handle that exit status as an unconfirmed stop.
