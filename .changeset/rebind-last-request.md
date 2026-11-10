---
"agentvox": minor
---

Moving a call to another session no longer opens the new call with a false warning, and a request whose session died mid-turn is no longer reported as not received.

- **Claude was working on a request when you moved the call.** You hang up in one session while Claude works on a spoken request there, then press Call in another session. Before, the new session's band read "Claude didn't receive your last request" before you had said anything, and the companion page said Claude did not receive it and that the new session had never been heard from. Claude had the request and kept working on it. Now the new call shows nothing about it; Claude finishes it in the first session's terminal.
- **A request had not reached Claude when you moved the call.** The bridge withdraws it from the first session and stops following it. On the new call, the band and the page now say "Claude didn't receive your last request in <first session>", naming that session as the band does elsewhere. The new call's voice model also knows quietly, so it can answer if you ask. The warning shows on that one call, and clears when the call ends or you make a request in the new session.
- **The session's process went away while Claude was working on your request.** The band and the page now say your last request "may not have finished", as the voice already did, instead of "didn't receive". That stays after you resume the session.

**Breaking: update the vox plugin and the bridge together.** The bridge state gains `agent.movedFrom` and the delivery state `unfinished`. A band older than this bridge refuses any state with a field it doesn't know, so with an older plugin the band shows the bridge as unreachable.
