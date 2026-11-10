---
"agentvox": minor
---

Moving a call to another session no longer opens the new call with a false warning, and a request whose session died mid-turn is no longer reported as not received.

- **Claude was working on a request when you moved the call.** You hang up in one session while Claude works on a spoken request there, then press Call in another session. Before, the new session's band read "Claude didn't receive your last request" before you had said anything, and the companion page said Claude did not receive it and that the new session had never been heard from. Claude had the request and kept working on it. Now the new call shows nothing about it; Claude finishes it in the first session's terminal.
- **A request had not yet started when you moved the call.** What the new call says depends on where the request was.
  - **Not yet picked up by the first session.** The bridge withdraws it from that session. The band and page say "Claude didn't receive your last request in <first session>", naming the session as the band does elsewhere.
  - **Already handed to the first session.** For example, Claude there was busy, so the request was waiting behind its current work. It stays there and runs after that work. Before, the new call warned that Claude didn't receive it. Now the band and page say plainly, with no warning: "Your last request is still with <first session>: Claude picks it up there after its current work". Its result appears only in that session's terminal.

  Either way, the new call's voice model is told quietly, so it can answer if you ask, and it never offers to report the result on this call. The sign shows on the first call that connects, and clears when that call ends or you make a request in the new session.

- **The session's process went away while Claude was working on your request.** The band and the page now say your last request "may not have finished", as the voice already did, instead of "didn't receive". That stays after you resume the session.

**Breaking: update the vox plugin and the bridge together.** The bridge state gains `agent.movedFrom` (with a `status` of `withdrawn` or `handed-over`) and the ending `unfinished`, which `agent.lastEnded` reports and a request in flight is never in. A band older than this bridge refuses any state with a field it doesn't know, so with an older plugin the band shows the bridge as unreachable.
