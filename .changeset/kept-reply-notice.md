---
"agentvox": patch
---

When a call drops and the bridge keeps a reply of Claude's to offer on your next call, the bridge now tells the session so. Before, a reply that was held behind a permission question showed "Not spoken (no-live-call)" even though the next call would offer it, and a reply that was sent but left unheard showed nothing after its "sent" line. Now the session gets one further notice for the kept reply. A hang-up, a replacement call or a re-bind still shows "Not spoken (no-live-call)" for a held reply, because those keep nothing.
