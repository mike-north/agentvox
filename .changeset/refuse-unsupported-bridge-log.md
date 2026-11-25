---
"@agtvox/plugin": patch
---

Bridge startup now reports an error naming `server.log` when the log is a named pipe, avoiding a startup hang. Existing logs must be regular files owned by the current user.
