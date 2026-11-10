---
"@agtvox/plugin": minor
---

Hand each call's reply token to Claude without a visible turn. When a call bound to this session
starts, or a new token replaces it during the call (another page or the phone taking the call
over), the band asks the bridge for the call's token and appends it to the main conversation as a
hidden row, again after the main conversation is compacted or the session id changes, and never to
a subagent's conversation. Wherever the band draws a row, a tool call or a tool's result, the token reads `vrt_…`.
The voice-etiquette skill tells Claude to pass the token with every `say`, never to speak it or
give it to a subagent, that subagents (forks included) never speak, how to answer the new held and
refused outcomes, and to act on a spoken request as transcribed, asking one short question only
when it looks misheard.
