---
"agentvox": patch
"@agtvox/plugin": patch
---

`vox say` and the plugin's bridge starter now accept `VOX_PORT` only as a whole number from 1 to 65535; any other value (a host, a path, a sign or spaces) means the default port 7331, so a hostile environment can no longer send spoken text to another host. The starter also keeps `~/.agentvox` private to you (mode 0700) and `server.log` readable only by you (mode 0600), tightening copies an earlier version left open.
