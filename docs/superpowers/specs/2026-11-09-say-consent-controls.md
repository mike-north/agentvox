# What `say` may carry while consent is at stake

Status: accepted and built: the say-hold, the trigger-phrase refusal, and main-agent-only `say`
through the per-call reply token ([Main-agent-only `say`](#main-agent-only-say); its design is
[the reply-token spec](2026-11-09-reply-token.md)).

## Why

The bridge approves a permission, stops Claude or ends the call when the voice model speaks the
phrase for it. Whatever reaches the voice model can try to talk it into that phrase, and Claude's
`say` text reaches it verbatim. Since the related consent change, a phrase counts only after the
user has spoken since the question (or the call's start). Two holes stay open:

- A reply that contains the phrase only has to be read aloud.
- A reply that arrives while a permission waits for the user's answer sits in the model's
  context right beside the question.

## The rules

1. **No trigger phrase in `say`.** The bridge refuses `say` text that would be heard as "Stopping
   Claude now", "Hanging up", or the pending permission's codeword, anywhere in it
   (`containsTriggerPhrase` in `core/triggers.ts`). The reply is not spoken and not held. "Heard as"
   means the match ignores:
   - case, punctuation and spacing;
   - compatibility forms (fullwidth letters), accents and other combining marks;
   - Cyrillic and Greek letters that imitate Latin ones, read as the Latin letter, so a word
     spelled wholly in them is caught;
   - any other letter outside a to z, which may stand for any letter when it is a Latin one (small
     capitals such as `ʜᴀɴɢɪɴɢ`, `ŋ`) or when its word, as written, also holds letters a to z
     (Armenian `օ`, Cherokee `Ꮋ`, Lisu `ꓑ` inside a Latin word). Whether a word holds a to z is
     decided before the Cyrillic and Greek map, and over the word between visible breaks, so an
     invisible character inside it does not hide that it mixes scripts. This general rule was
     chosen over a longer letter list and over UTS #39 confusable skeletons, which would need a
     large table as a new dependency. A word written wholly in another script has no such
     letters: it is matched exactly after the map, so ordinary Russian or Ukrainian ("Мы идём на
     пляж или нет?") never matches by its length alone;
   - kana, kanji, hangul and bopomofo never stand for another letter, since no Latin letter is
     mistaken for one, and a run of them is a word of its own. Japanese and Chinese put no space
     between words, so without that a Latin word inside a clause ("そのコードを見たClaudeの感想")
     would make the whole clause one mixed word that matches any phrase of its length. Cut out on
     its own, the Latin word is matched like any other ("すぐにhanging upします" is refused);
   - word breaks moved, hidden or missing: a hyphen, soft hyphen, zero-width space or joiner inside
     a word or between the words, or the words run together ("hangingup").

   The phrase's ends must still fall on word ends, so "stopped", "hung" or "stopping the server"
   pass. A sentence such as "I'm hanging up the old config" is refused, and Claude is told to
   rephrase it. **Not caught:**
   - a phrase split across two says sent back to back ("Hanging", then "up."), which the voice
     model may speak as one sentence if both arrive within the 700 ms quiet flush that ends a
     sentence. Each say is checked on its own;
   - a word written wholly in lookalikes from a script other than Cyrillic or Greek (Lisu capitals,
     for example);
   - a kana, kanji or hangul letter that resembles a Latin one standing in for it inside a Latin
     word (hangul `ㅇ` for `o`), since those letters never stand for another; a voice reads such a
     letter in its own script.

   The same check covers the excerpt the voice model is given when a turn ends without a `say`
   (the opening of Claude's final text, which the model may repeat). An excerpt that holds a phrase
   is left out, and the model is told only that the answer is in the terminal.

2. **Replies wait while a permission waits.** While a permission is held for the user's spoken
   answer, an accepted reply is held, not spoken, at most four of them. They play in order, keyed
   to the request they were attributed to when they play, once the permission is settled:
   - **answered by voice:** after the router's "Permission granted/denied" note;
   - **expired:** when the hold runs out to the terminal, at most 60 seconds after the question;
   - **withdrawn:** when Claude Code stops waiting (answered in the terminal, the hook timed out);
   - **session gone:** when the bound session is no longer reachable.
3. **Held replies never outlive their audience.** They are dropped unspoken when:
   - the call ends: hang-up, a dropped call, or the bridge shutting down, which ends the call
     first;
   - the bridge is re-bound: the replies were the previous session's;
   - the voice transport refuses one when it is due.

   A call that dropped (an end the user did not choose) keeps the latest held reply for the next call,
   offered like a reply the drop left unheard (see the spoken reply notices spec). No other ending
   replays a held reply into a later call.

4. **A fifth reply is refused.** Claude waits on the permission itself, so a held reply is rare: a
   subagent, a background process or another local caller. The cap keeps such a flood from piling
   up behind the question.

## What Claude is told

Each case is a `say` outcome, shared by the MCP tool and `vox say` (`tools.ts`). Names describe
the situation, like `no-live-call` and `not-bound-session`.

| Outcome                   | Result text                                                                                                                                                                                                                                                                       |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `held-for-permission`     | Held: a permission question is waiting for the user's spoken answer. This reply plays once it is answered or passes to the terminal, within about a minute. If the call drops first, it may be offered on the user's next call; if the user ends the call first, nobody hears it. |
| `hold-full`               | Not spoken: four replies are already waiting behind a permission question; nobody heard this one. Put your reply in the terminal.                                                                                                                                                 |
| `contains-trigger-phrase` | Not spoken: the text contains a phrase the voice agent acts on (stopping Claude, hanging up, or a permission answer). Rephrase it without that phrase.                                                                                                                            |
| `reply-token-refused`     | Not spoken: the reply did not carry the current call's reply token (HTTP 403). The text says to use the token from the latest Agent Vox message, that subagents report to the main agent, and to update and restart when every reply is refused.                                  |

A held reply is never reported as spoken unless it was handed to the voice model. Its single
notice in the calling session comes at its final fate:

- the usual sent line when it plays;
- a not-spoken line with the reason when it is dropped.

`held-for-permission` itself shows no notice.

## Threat model

- **In scope:** text that reaches the voice model and was steered by injected content. That covers
  Claude after a prompt injection, a subagent, and any local caller of `/api/tools/say`. The rules
  above stop such text from carrying a trigger phrase, or from sitting beside a pending question.
- **Skills are out of scope for `say` controls, by design.** A skill runs as the main agent, with
  its full powers, inside the same trust boundary as everything else the main agent does. The
  defense is choosing which skills to install. What still holds against a hostile skill: `say` can
  never carry a trigger phrase, and a verdict needs the user's speech after the question.
- **`say` text can still steer the voice model.** A reply spoken before a permission sits in the
  model's context; replies are held only while one waits. Such a reply could tell the model to
  approve on whatever the user says next. The bridge checks that the user spoke after the
  question, not what they said, which is the consent invariant: raw speech is never parsed. So
  whoever can speak (the main agent, or anyone holding the token) cannot grant a permission
  without the user speaking after the question, but can try to talk the voice model into
  treating that speech as a yes. This holds until signed taps land. Do not add skill-specific filtering to
  `say`.
- **The reply token proves possession, not identity.** It stops a subagent reporting aloud out of
  habit, and injected text that cannot run commands, because neither holds the token. Until
  pairing (local caller authentication) lands, it does not stop an injected agent that runs
  commands, a forked subagent (which starts with the main conversation, token included), or
  anything that reads the session's transcript file.
- **The token is visible to the user.** The plugin draws it as `vrt_…` wherever it shows a row:
  the user's and Claude's messages, tool calls and their results, and folded runs of calls (which
  it unfolds into rows when one holds a token). Where the plugin is absent or older, the
  envelope's token line and a `vox say --reply-token` command show it in full on the user's own
  screen. The permission dialog for a `vox say --reply-token …` shell command shows the command in
  full even with the plugin, since a plugin cannot redraw that dialog; it appears only for CLI
  users who have not allowed `Bash(vox say:*)`. Thinking blocks show it in full too, wherever
  thinking is drawn (ctrl+o, the desktop app's thinking view), since a plugin cannot redraw
  thinking; how often a summarized thinking block keeps the literal token is not known. It is
  never spoken, never sent to the page, and never written to the event log. The voice model
  gets a token written out literally only as `vrt_…`: text from outside the bridge (a
  permission's description, such as that `vox say` command; a progress step; a turn's excerpt) is
  masked before it is cut to length, since a cut inside a token leaves its start where no later
  mask finds it, and every append is masked again on its way out. That mask also takes a token
  whose `_` is URL-encoded (`vrt%5F…`) and one cut short by an ellipsis. A token encoded some
  other way, such as a JSON body that escapes its `_` as `\u005f`, is not masked; Claude writes
  the token as it was given. The plugin's drawn rows mask whole tokens only, since it masks before
  anything is drawn or cut.
- **Not a wall against code already running as the user.** Such code can call the bridge
  directly. Local caller authentication is a separate design.

## Main-agent-only `say`

A `say` without the call's reply token is refused with `reply-token-refused`, after the session
filter and the no-live-call check, and before the rules above.

- **Lifecycle:** one token per call. The bridge mints it when the call starts and retires it at
  hang-up, when the call is replaced, and on a bind to another session; binding the same session
  again keeps it. Any number of replies may use it.
- **Delivery:** the plugin appends it silently to the main conversation at call start (and again
  after a compaction or `/clear`), and every request envelope carries it again. The voice model
  still greets on its own as soon as the call connects.
- **Refusal:** a reply with no token, a wrong token or a retired token gets one refusal on both
  surfaces, telling Claude to use the latest token or, when every reply is refused, to have the
  user update Agent Vox and restart the session. Text that holds a token is refused as invalid
  input, so the token is never spoken.

The voice-etiquette skill still tells every subagent, forks included, not to call `say`, since the
token cannot tell them apart from the main agent once they hold it.

Evidence that origin cannot be told apart otherwise, from Claude Code 2.1.322:

- **MCP calls:** `_meta` carries `claudecode/toolUseId` to every server, but `claudecode/agentId`
  only to Anthropic's remote server.
- **Bash children:** they see the session id but no agent or tool-use id.
- **Hooks:** `agent_id` appears in hook input only for subagents.
