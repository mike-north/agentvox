---
"agentvox": patch
---

If a laptop page loses its connection while a call is connecting, it has about five seconds to reconnect and keep its call. After that, Agent Vox cancels setup, closes any voice session it knows about, and asks the page to start the call again.

A voice service request can wait up to 20 seconds before the page reports that it took too long. A stalled start then releases the next start to contact the service. The bridge closes sessions it learns about, but the service can create a session without returning its ID in time.

After accepting a stop, `vox stop` waits for the accepting bridge to exit. If it cannot connect to the private socket, it reports that no bridge answered there.
