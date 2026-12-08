---
"agentvox": patch
---

Keep the laptop call running until the phone applies its answer and confirms over its sealed call channel that WebRTC is connected, its data channel is open and remote audio is available. If setup fails before the move starts, or the phone hangs up during setup, the laptop keeps the call. A completed move leaves “Call moved to your phone” visible on the laptop tab that carried the call. Hang up stops laptop capture even while the bridge socket reconnects.

While a call moves, each spoken request reaches the agent once: the phone shows “connecting” with its microphone silent from the moment its audio is up until the laptop hands it the call, typically under a second. In that gap only the laptop hears the user, and for a fraction of a second as the call is handed over neither device does.

Both provider sessions can be open and billed during the 30-second setup budget and up to 15 seconds of local waiting for close. Provider billing can outlast that window if the close does not reach the provider.
