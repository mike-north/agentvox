---
"agentvox": patch
---

When a call drops before the voice agent has said all of Claude's reply, the next call on the same session now offers it. Once the new call is up, the voice agent says that Claude answered your request before the call dropped, gives the whole answer, and skips anything you have changed since. A call counts as dropped when it ended without you or the bridge asking for it: the connection was lost or the voice service ended it, the page holding the call vanished and did not come back within a few seconds, or a phone call could not be set up because the phone never received its answer. A call you hung up, replaced with a new call, or handed off to the phone is not a drop: its unheard reply is not offered again. The reply may be out of date by then, and a long one takes a while to hear at the start of the call. Only the latest unheard reply is offered, and no reply is offered more than twice across calls. Nothing is offered if Claude has sent a newer reply in the meantime, even one sent while no call was up, the bridge was bound to another session, or you ended the conversation.

A hang-up the voice service never confirmed is no longer shown as a dropped call when its connection closes after the bridge has stopped waiting for it.
