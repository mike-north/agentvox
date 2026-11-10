---
"agentvox": patch
---

A phone link no longer lets anyone but the phone that joined follow or steer the call. Before, anyone who opened the same link while its page was still served (15 minutes) could read the call's state, including the session's name, folder, id and a held permission question, and could mute or hang up the call until it ended. The call's status and controls now go only to the phone that joined, sealed under a key only its offer carried, and the bridge ignores control writes that do not open under that call's key. About 20 seconds after a phone call ends, or when the bridge is stopped during one, the bridge overwrites the call's status in the bucket with nothing, so the last state no longer stays readable for the 12 hours its address is valid. The phone's offer is overwritten as soon as the bridge has read it, so someone who can read the bucket and holds the link has only the moment before the call is answered. Your own phone's call works as before.
