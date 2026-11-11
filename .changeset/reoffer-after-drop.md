---
"agentvox": patch
---

When a call drops before the voice agent has said Claude's reply, the next call on the same session now offers it. Once the new call is up, the voice agent says that Claude answered your request before the call dropped, gives the answer, and skips anything you have changed since. The reply may be out of date by then, and a long one takes a while to hear at the start of the call. Only the latest unheard reply is offered, and no reply is offered more than twice across calls. Nothing is offered if Claude has sent a newer reply in the meantime, the bridge was bound to another session, or you ended the conversation. A call you hung up, replaced with a new call, or handed off to the phone is not a drop: its unheard reply is not offered again.
