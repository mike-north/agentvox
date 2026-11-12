# The voice band's states

The band is the row the `vox` plugin draws above Claude Code's prompt. This document says what it
shows in each state, on the desktop app and in the terminal, and why. It is the reference the
band's tests assert against. It was settled by iterating on the running band with the maintainer.

## Principles

- **Assume ready.** When nothing is wrong and nothing is under way, the band states no state; it
  offers the one thing to do. UI appears only for what needs attention.
- **Controls are borderless.** A border means a toggle is on (Help open, microphone muted); see
  `ToggleButton`. There is no other pressed state in the engine.
- **Nothing shifts.** Where a control survives a state change, it keeps its place: Hang up leads
  the status from the moment a call here is under way until it ends.
- **Something under way shows the spinner.** The braille spinner (`⣾ ⣽ ⣻ ⢿ ⡿ ⣟ ⣯ ⣷`, one frame
  every 100 ms) takes the place of an emoji, drawn dim. Help never shows the spinner: the words say
  what is under way.
- **No yellow text.** It is unreadable on the light band. A warning is the ⚠️ emoji with words in
  normal ink.
- **Errors are not call state.** Anything wrong that the person can act on is a red line at the
  bottom of the band, one per problem, under the status row, which still says where the call is.
- **Help explains.** ℹ️ opens help below the band's rows, without replacing them. On desktop it
  does not repeat what the row already says in words.

## Faces and words

| Thing                       | Face                                         |
| --------------------------- | -------------------------------------------- |
| Begin a call                | `📞 Begin voice call` (a button, words)      |
| Go to the voice page        | 🗣️                                           |
| Mute toggle                 | 🎙️ unmuted (borderless), 🔇 muted (bordered) |
| Hang up                     | 🛑                                           |
| Help toggle                 | ℹ️ (bordered while open)                     |
| Confirm / cancel a question | ✅ / ❌ (`ConfirmationButtons`)              |
| Something under way         | the spinner, dim                             |

## States, seen from this session

The desktop column is what the desktop app draws; the terminal draws the same marks as emoji
with fewer words (its captions are on hover and in help).

| State                                                                       | Desktop status row (left … right)                                                 |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Ready: no call, no Agent Vox running, or another session bound with no call | `📞 Begin voice call` … (no help)                                                 |
| Starting Agent Vox (after a press)                                          | ⣾ Starting Agent Vox… … ℹ️                                                        |
| Asking the bridge to place the call                                         | ⣾ Calling… … ℹ️                                                                   |
| Placed, waiting for the page                                                | 🛑 ⣾ Starting the call… … 🗣️ ℹ️                                                   |
| The page is connecting                                                      | 🛑 ⣾ Connecting… … 🗣️ ℹ️                                                          |
| Live here                                                                   | 🛑 **On a call** (bold green) … 🗣️ 🎙️ ℹ️                                          |
| Live here, muted                                                            | 🛑 **On a call · muted** … 🗣️ 🔇 (bordered) ℹ️                                    |
| The placement lapsed (the page never started it)                            | `📞 Begin voice call` …, and the red line "The call didn't start: check the page" |
| A call live in another session                                              | 📞 On a call in _label_ (faded) `Switch to this session` … 🎙️ 🛑 ℹ️               |
| A call starting in another session                                          | 📞⣾ A call is starting in _label_ (faded) `Switch to this session` … 🛑 ℹ️        |
| Asked to hang up the other call                                             | ⚠️ Hang up the call in **label** and call from here? … ✅ ❌ ℹ️                   |

On the terminal a live call here is a green stripe across the row with the caption "Voice
active", and the Call controls are `📞 Begin voice call` (nothing up anywhere) or `📞` (switch here).

Marks that can join a live call here: ✋ waiting for your permission, ⚠️ or ❓ call health,
📱 the call is on your phone, 📱⣾ a phone link waits. A phone link waiting gets its own line with
**Cancel link** on desktop and ❌ in the terminal to cancel it. The control retires only the
link displayed when it was rendered. A consumed or expired link has no cancel action, and closing
the QR window does not cancel a link.

While a press waits on the bridge (mute, for example) the control is drawn dim; its face does not
change until the bridge confirms.

## The question

`Switch to this session` (or Call while another session holds a call) asks before hanging up the
other call. The session's name is bold. Help for it explains the choice:

- You may only have one voice call active at a time. Switching to this session will hang up the
  call in _label_. ("the call starting in" while it starts; "the phone call in" on a phone.)
- ✅ Switch to this session ❌ Keep the call in _label_

## Errors (red lines at the bottom)

At most one of each, in this order: the last Call press's own failure ("Can't call: …"), a
dropped call ("Your call dropped: … Press Call to start again."), a placement that lapsed, and the
`.env` settings any call needs. None shows while a press or its question is under way.

## Help

One line per control on the row (its face and what it does), then `ℹ️ Hide this help`. A mark
gets a line only where the row does not already say it in words: on desktop the status marks are
words already. When the band has too few rows, help's lines join into one.
