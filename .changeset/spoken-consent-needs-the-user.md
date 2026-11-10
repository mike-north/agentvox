---
"agentvox": minor
---

Spoken consent now needs the user's own voice. A permission is approved or denied by voice only
after the user has spoken since the question was asked, and only by speech that began around or
after the question and before the voice agent's phrase. Stop and hang-up act only once the user
has spoken in the call. If the voice agent says an approval phrase on its own, the permission stays
pending, and the terminal prompt takes over when the hold runs out. Permission codewords are now
two words ("copper falcon") from a much larger set, never repeated within a call. Tool names and
commands reach the voice agent bounded, on one line and never beside the codeword; quotation marks
and the characters of the voice model's control tokens are neutralized, and the user's name is
quoted wherever it appears in the voice agent's instructions.

**Breaking:** a call's user name (`?user=`, `--user`, `VOX_USER_NAME`) may no longer contain
invisible format characters, brackets, quotes, backticks, backslashes or a vertical bar. To
migrate: if `vox start` or `vox link` now stops with "invalid VOX_USER_NAME" or "invalid --user",
remove those characters from the name in your shell profile or `.env` (for example
`Robert "Bob" Smith` becomes `Robert Bob Smith`). A page address with such a name still opens the
call, which then says "the user".
