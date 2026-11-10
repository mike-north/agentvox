---
"agentvox": patch
---

Spoken consent now needs the user's own voice. A permission is approved or denied by voice only
after the user has spoken since the question was asked. Stop and hang-up act only once the user has
spoken in the call. If the voice agent says an approval phrase on its own, the permission stays
pending, and the terminal prompt takes over when the hold runs out. Permission codewords are now
two words ("copper falcon") from a much larger set. Tool names and commands reach the voice agent
bounded and on one line, never beside the codeword. A call's user name (`?user=`, `--user`,
`VOX_USER_NAME`) may no longer contain invisible format characters, brackets, quotes, backticks,
backslashes or a vertical bar.
