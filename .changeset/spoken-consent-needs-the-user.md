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
quoted wherever it appears in the voice agent's instructions. Where the name goes into text the
voice agent or Claude reads, its invisible format characters (such as tag characters) are left out,
except the zero-width joiner and non-joiner; the page shows the name as given.

**Breaking:** a call's user name (`?user=`, `--user`, `VOX_USER_NAME`) may no longer contain the
bidirectional controls, the zero-width space, the byte-order mark, brackets, double quotes,
backticks, backslashes or a vertical bar; the zero-width joiner and non-joiner and the soft hyphen
stay allowed. Such a name never stops anything: Call, `/vox:voice`, `vox start` and a page address
all go ahead without it, and the call says "the user". `vox start` and `vox link` warn
"VOX_USER_NAME not used:" (or "--user not used:", or "VOX_USER_NAME in ~/.agentvox/.env not
used:" for a name from the settings file) with what they found, and `vox doctor` and the
`doctor` tool report it. Only a `vox link --user` typed with such a name is refused (exit 2). To be
called by name again, remove those characters from the name in your shell profile or `.env` (for
example `Robert "Bob" Smith` becomes `Robert Bob Smith`).
