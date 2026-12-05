---
"agentvox": patch
"@agtvox/contracts": patch
---

`vox stop` no longer cuts off the notice telling a shell agent's caller what happened to their requests. The bridge now waits while the notice is being spoken, up to thirty seconds, keeps long notices short enough to say in that time (counting only the dispositions that occurred), gives a request made during the notice time to be refused aloud, and, if the caller may have missed any of it, says so on stderr while still stopping.
