---
"agentvox": patch
---

The bridge now gives up on a bucket request after 5 seconds when using a phone link. Before, a request the bucket accepted and never answered stalled whatever waited on it for as long as the bridge ran. The offer could go unread, so the phone gave up with "did not answer". Status updates stopped, so the phone's link read lost. The ended call's status was never erased, so it stayed readable through its address. A hung request now fails like any other storage error: it is logged with a "did not answer … within 5 s" reason, the next poll or heartbeat tries again, and the erasure still runs. A hung `vox link` fails after 5 seconds with that reason instead of waiting forever.
