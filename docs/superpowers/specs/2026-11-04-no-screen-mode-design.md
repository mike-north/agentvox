# Calls without a screen

Status: proposal for the maintainer to approve. Not scheduled: the Daily driver milestone comes
first. No code changes accompany this document.

## Why

[Principle 1](../../product-principles.md) says the session is real and the call works without a
screen: at your desk, voice is a way into a session you can see; away from it, for example out
walking the dog, the call still works fully and things are described aloud instead of printed to
the console. [Milestone 2](../../milestones.md), "Nothing to look at", adds that decisions must be
makeable by ear, that the phone is one way to be in this mode, and that surviving a dropped
connection is part of it.

The maintainer's framing: this is about whether we can assume you have a visual in front of you,
not about security, and the product works well in both modes.

Today the product assumes a screen almost everywhere it has to choose. This document describes what
a good call without one is like, how the system would know which situation it is in, what changes
for Claude and for the voice model, how decisions by ear stay safe, what can ship first, and what
only the maintainer can decide.

## How to read this

Every proposal is tagged with where it comes from:

- **[P1]** … **[P13]**: follows from that product principle.
- **[M2]**: follows from the Nothing to look at milestone.
- **[Framing]**: from the maintainer's framing above.
- **[Call]**: my own judgement. These are the parts to push back on.
- **[Unverified]**: reasoning about how a real call behaves. This was written without a bridge,
  microphone or API key, so nothing about live audio, the voice model's compliance or a phone on a
  real network was tried.

Two words used throughout: **screen mode**, where the user can see the Claude Code session (the
terminal or desktop app), and **no-screen mode**, where they cannot. The mode is about the user's
situation, not the device: a laptop page with a headset in the kitchen is no-screen; a phone at the
desk used as a headset is screen mode.

## Where the product assumes a screen today

Found by reading the code at `main` (d94e64c). Paths are relative to the server package unless they
say otherwise.

| #   | Where                                                                                                 | What it assumes                                                                                                                                                                                                                                                                                                                                                               | Effect when the user cannot see                                                                                                                                                                                                                                                                                                       |
| --- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Request envelope, `src/claude/envelope.ts` (`REPLY_LINE`)                                             | "Code, paths, lists and long output stay in the terminal."                                                                                                                                                                                                                                                                                                                    | Claude puts the substance where the user cannot reach it and speaks a pointer to it.                                                                                                                                                                                                                                                  |
| 2   | Voice instructions, `src/openai/prompt.ts`                                                            | "Keep every spoken turn short; the screen and the terminal carry the detail." Claude Code is described as showing "anything long or visual … in the terminal". Long output is summarised and "the detail is on screen or in the terminal".                                                                                                                                    | The voice model tells the user to look somewhere they cannot.                                                                                                                                                                                                                                                                         |
| 3   | `voice-etiquette` skill (plugin directory, `skills/voice-etiquette/SKILL.md`), rules 3 and 4          | Visual material goes in the terminal; `say` points at it ("the diagram is in the terminal"). Rule 6 already says the user "may not be looking".                                                                                                                                                                                                                               | Same as 1. Rule 6 is the one place that already allows for no screen, and only for questions Claude asks.                                                                                                                                                                                                                             |
| 4   | Nothing                                                                                               | No signal anywhere tells Claude or the voice model whether the user can see. The bridge knows which path a call came in on (`media` for the laptop page, `remote-media` for the phone, `src/server.ts`) but uses it only to word log lines.                                                                                                                                   | Neither side can adapt even if it wanted to.                                                                                                                                                                                                                                                                                          |
| 5   | Permission ask, `src/core/delegation-router.ts` and `permissionInstructions` in `prompt.ts`           | The voice model is given a one-line description (`describeToolRequest` in `src/claude/hooks-receiver.ts`: "run `<command>`" cut to a summary length, "edit src/foo.ts" with nothing about the change) and told not to read commands out. Claude itself is blocked inside the permission hook while the question is asked, so it cannot explain either.                        | The user is asked to approve something they can only half hear. "What exactly is the change?" has no answer.                                                                                                                                                                                                                          |
| 6   | Every way a held permission ends without a spoken verdict, in `delegation-router.ts`                  | After 60 seconds, when a second permission arrives while one is held, when one arrives while no call is up, when the call ends, or on a terminal permission notice, the permission is released to Claude Code's own dialog and the voice model says "the permission prompt is now shown in Claude's terminal" or "Claude is waiting for a permission answer in the terminal." | A dead end. Claude Code waits at a dialog nobody can see until the user is back at the desk; the work stalls for the rest of the walk.                                                                                                                                                                                                |
| 7   | Turn end without a `say`, `delegation-router.ts`                                                      | "The full answer is in the terminal. It begins: …"                                                                                                                                                                                                                                                                                                                            | The voice model can offer only the first 300 characters of an answer it was told lives on screen.                                                                                                                                                                                                                                     |
| 8   | Dropped call, phone path, `docs/phone-link.md` and the mailbox design                                 | A phone link carries one call and is minted only on the laptop (`vox link` or the page's button). After a drop the phone page disables Start and asks the user to "ask the laptop for a fresh link".                                                                                                                                                                          | Away from the laptop, a dropped phone call cannot be rejoined at all.                                                                                                                                                                                                                                                                 |
| 9   | Dropped call, results, `delegation-router.ts` (`onVoiceEnded`, `#outlivedCall`)                       | When a call ends, its requests in flight are marked as outliving it and "nothing more about them is spoken, in this call or the next": no acknowledgement, no progress, no "finished without a spoken summary", no "it did not reach Claude".                                                                                                                                 | After a drop and rejoin, the user may never hear how the request they made just before the drop ended.                                                                                                                                                                                                                                |
| 10  | Dropped call, `say`, `src/claude/adapter.ts` and `say` outcomes in the contracts package (`tools.ts`) | A `say` from the bound session answers "Sent to the voice agent." whether or not a call is up; with no call, the router drops it (`voice offline; dropped`) and keeps nothing.                                                                                                                                                                                                | Claude believes it told the user something it did not. A result Claude speaks during a drop is lost. This also bears on [P4].                                                                                                                                                                                                         |
| 11  | Rejoin briefing, `src/core/recap.ts`                                                                  | The new voice session is told "work from the last request is still in progress; its result will arrive as commentary", and not to announce anything.                                                                                                                                                                                                                          | Because of 9 and 10, the promised result arrives only if Claude calls `say` after the new call is up; a turn that ends without one, or a request that turns out undelivered, is never mentioned. Work that finished during the gap is not in the briefing at all, so the user is greeted as if nothing happened. Also a [P4] problem. |
| 12  | Voice instructions are fixed for the call, `buildInstructions` in `prompt.ts`                         | The Live API does not allow changing a session's instructions after it starts; later changes are appends, each under 500 tokens.                                                                                                                                                                                                                                              | Not a bug, but a constraint: anything mode-specific that can change mid-call must be an append, and the base instructions must not contradict it.                                                                                                                                                                                     |

## 1. What a good no-screen call is like

Each moment shows today's behaviour (as I read the code; **[Unverified]** for how it sounds) and
the target. The target dialogue is illustrative wording, not a script.

### Asking for a change

The user is on a walk, phone in pocket, earbuds in.

> **User:** Can you make the retry limit configurable? Default stays at three.
>
> **Voice:** On it.

This already works: the request reaches the session the same way from either path. What changes
is everything after it. One addition in no-screen mode **[Call]**: if the request is ambiguous in a
way the user would normally resolve by glancing at the code ("the limit in the client, or the one
in the worker?"), the voice model or Claude asks, rather than picking one and leaving the choice to
be noticed in the terminal later.

### Hearing the result

**Today:** "Done. I made the retry limit configurable; the details are in the terminal."

**Target [P1][P3]:**

> **Voice:** Done. The retry limit is now an option on the client, defaulting to three, and the
> worker reads it from the same setting. I added two tests and the suite passes. Want the details
> of either file?

The difference is not length; it is that the reply carries the facts the user would otherwise have
read: what changed, where in words ("the client", "the worker"), and whether it works. The detail
still goes to the terminal, so it is there when the user is back.

### Reviewing a diff by ear

**Today:** the voice model is told never to read a diff, and Claude is told to keep diffs in the
terminal, so a diff cannot be reviewed without a screen.

**Target [P1][M2], shape is a [Call]:** a diff is reviewed in layers, at the user's pace.

1. **Headline.** How many files, and the one-sentence intent. "Three files. The main change is in
   the parser: it now rejects empty input instead of returning null."
2. **Per file, on request.** "Next" or "tell me about the parser" gets what changed and why, in
   speech: "In the parse function, there's a new check at the top: if the input is empty, it throws
   a validation error. The old null return is gone, so the two callers that checked for null now
   catch the error instead."
3. **Exact lines, only when asked.** Code is spoken as prose ("if the count is zero, return early"),
   never character by character. Names are said as words ("the parse options type"), paths as
   places ("the parser module in the server package").
4. **The decision.** "Want me to keep it, change something, or revert it?"

Each layer is one `say` of at most six sentences **[P3]**; going deeper is the user's choice, a new
spoken request ("go on", "what about the tests?"). That keeps every reply short and still lets a
determined user hear everything. It costs round trips: hearing a large diff fully by ear is slow,
and that is acceptable because the default is the headline.

### Approving a tool use

**Today [Unverified]:** the voice model is handed "run `git push --force-with-lease origin …`",
cut to a summary length, and told to describe it rather than read it, so the user hears something
like:

> **Voice:** I'd like to push the branch. May I?

with nothing about what would be replaced, and no fuller description to answer a question from. If
the user does not answer within 60 seconds, the voice model says "the permission prompt is now shown
in Claude's terminal", which is a dead end on a walk.

**Target [P2][M2], details are [Call]:**

> **Voice:** I'd like to push the branch to GitHub, replacing what's there. It doesn't touch main.
> OK to go ahead?
>
> **User:** What's on the branch now that would be replaced?
>
> **Voice:** Just your earlier draft of the same change, two commits back.
>
> **User:** Yeah, go.
>
> **Voice:** Approving harbor.

The ask says what, where and whether it can be undone. The user can ask about it, and the voice
model can answer from a fuller description the bridge gives it (see section 4). If nobody answers,
the work does not freeze at an invisible dialog (section 4, "When nobody answers").

### A dropped connection

The phone loses signal under trees for about a minute, during which Claude finishes the work.

**Today:** the call ends. On the phone, Start is disabled and the page asks for a fresh link from
the laptop, which is at home. If the user were on the laptop page instead and started a new call,
the voice model would greet them as if nothing happened and wait for a result that, per gaps 9 to
11, never comes.

**Target [M2][P4]:**

> _(the user taps the rejoin button, or reopens the page)_
>
> **Voice:** Back. While you were gone I finished the retry change and the tests pass. I'm waiting
> on your OK to push it.

Three things make that possible, all developed in section 5: a way to rejoin without the laptop,
a record of what happened while no call was up, and a catch-up spoken first when the user is
without a screen.

## 2. How the system knows which mode it is in

### What a wrong guess costs

The two errors are not symmetrical. **[Call]**, from [P1] and [P3]:

- **Assuming a screen when there is none** fails the user: results point at a terminal they cannot
  see, a permission ends in a dialog they cannot reach, and the work stalls until they are home.
  The user cannot fix it from where they are, except by guessing what to ask.
- **Assuming no screen when there is one** wastes time: replies carry facts the user could have
  read, and permission asks are wordier. It is irritating, against [P3], but recoverable in one
  sentence ("I can see the screen").

So when the evidence is unclear, leaning towards describing aloud is the safer error. That fits
[P5]'s "defaults that lean conservative", although which default to ship is the maintainer's call
(decision 1).

### Options

| Option                         | How it works                                                                                                                                                                      | What it gets wrong                                                                                                                                                                                                                                                                                                                  |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. The call path implies it    | A call from a phone link starts in no-screen mode; a call from the laptop page starts in screen mode. The bridge already knows the path.                                          | The phone at the desk as a headset gets over-described (cheap error). The laptop page with a headset while cooking gets screen mode (expensive error), and nothing corrects it. It also never notices the user walking away mid-call.                                                                                               |
| B. The user says so            | "I'm stepping away" or "I'm back at my desk". The voice model recognises it and switches.                                                                                         | Needs a starting mode anyway. Users forget to say it, so the expensive error survives whenever they forget on the laptop path. Misrecognition is possible but harmless: the voice model says which mode it switched to, and the user corrects it.                                                                                   |
| C. A page or terminal signal   | The laptop page's visibility or focus, or recent typing in the Claude Code session (a prompt that is not a spoken request means someone is at the keyboard).                      | The page is not the screen that matters: the user watches the terminal with the page hidden behind it, so page visibility says "no screen" exactly when they are watching. Typing proves presence but silence does not prove absence; a user reading the terminal types nothing. A browser cannot see screen lock or display sleep. |
| D. Always describe aloud       | No mode at all: every call behaves as no-screen.                                                                                                                                  | At the desk, every reply is longer than it needs to be, every call, against [P3]. Simplest to build and never strands anyone.                                                                                                                                                                                                       |
| E. Path, then the user (A + B) | The path sets the starting mode; the user can change it at any time by saying so; the voice model confirms each change aloud in a few words; the page and the band show the mode. | Inherits A's expensive error on the laptop path until the user speaks up. Less than A, because one sentence fixes it and the voice model is told the mode can change.                                                                                                                                                               |

**Recommendation [Call]: E**, with C left out for now. C's signals are wrong in the commonest
desk case (page hidden, terminal watched), and a wrong automatic switch is worse than none,
because the user did not ask for it and may not notice it. Recent terminal typing might later be a
useful hint for switching back to screen mode only, which is the cheap direction; that is worth
revisiting once E has been used.

### Where the mode lives [Call]

- The bridge holds the mode for the current call: one value, set when the call starts from the
  path, changed by the user. It is part of the bridge's state, so the page and the band can show it
  and `vox doctor` reports it.
- The voice model learns it from its instructions at call start and from an append when it changes
  (gap 12 rules out anything else).
- Claude learns it from a line in each spoken request's envelope. Claude does not set or query the
  mode; it is the user's situation, not something the agent decides. That keeps it out of the
  agent's tools (see "Invariants" below).
- A user's spoken switch reaches the bridge the way stop and hang-up do: the voice model speaks a
  fixed short sentence ("Describing everything aloud from now on." / "Back to the screen.") and the
  bridge recognises it in the model's own speech. Switching mode is not consent to anything, but
  using the same mechanism keeps one way for speech to change bridge state [P2][P6]. The cost is
  two more phrases the voice model must say exactly.

## 3. What changes for Claude and for the voice model

### Per mode

|                    | Screen mode                                          | No-screen mode **[P1][M2], wording [Call]**                                                                                                                                                                                                                                                                           |
| ------------------ | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request envelope   | As today, plus a line: the user can see the session. | A line saying the user cannot see a screen: describe aloud whatever they need to understand and decide; never answer with only a pointer to the terminal; still write the full detail in the terminal for later.                                                                                                      |
| `voice-etiquette`  | As today.                                            | A no-screen section: lead with the outcome; say counts before items ("three files", "two failing tests"); name things as words, not paths or identifiers; describe a diff by intent and effect, layered as in section 1; describe a diagram's shape in words; end with what the user can ask next when there is more. |
| Voice instructions | As today.                                            | The base instructions stop saying the screen carries the detail; they say the user may or may not be able to see the terminal and that they will be told which. The mode append says: do not refer the user to the screen; offer to go deeper; ask for the decision in words; read numbers and names naturally.       |
| Permission asks    | As today.                                            | Fuller description, consequences stated, and no dead end (section 4).                                                                                                                                                                                                                                                 |
| Turn end, no `say` | As today.                                            | The voice model is not told "the full answer is in the terminal"; it is told Claude finished without a spoken summary and to offer to ask Claude for one, which is a new spoken request.                                                                                                                              |

The envelope's closing line is, by its own module comment, free to change without a plugin release:
the band never matches it. The skill does ship in the plugin, so its new section needs a plugin
release; the envelope line alone carries the behaviour until it lands.

### Keeping replies short and still enough to decide [P3]

No-screen mode does not raise the six-sentence, 900-character `say` cap **[Call]**. What changes is
what those sentences carry. Three rules, all **[Call]**:

1. **The outcome first, then what the decision needs.** If there is a decision, it is the last
   sentence, with its options.
2. **Depth is pulled, not pushed.** The first reply is a headline; the user asks for more. A reply
   that would need more than six sentences is a sign to split it and offer the rest.
3. **Never only a pointer.** "It's in the terminal" is allowed as an addition ("and the full list is
   in the terminal for later"), never as the answer.

An option I considered and do not recommend yet: give the voice model a longer, unspoken briefing
from Claude with each result, so it can answer follow-ups ("which tests?") without a round trip to
Claude. It would make follow-ups faster, but it means words Claude did not pass to `say` reaching
the user through the voice model's paraphrase, which the "Only `say` text is spoken" invariant
forbids. If round trips prove too slow on real calls, it is worth a design discussion of its own.

## 4. Decisions by ear stay safe

[P2]: your speech counts as a decision when you mean it as one, and not otherwise. The `AGENTS.md`
invariant holds throughout this design: the user's raw speech is never parsed to approve, stop or
hang up; only the voice model's exact trigger phrases are, and an approval or denial must carry the
pending request's codeword. Those phrases are a mechanism that may evolve, but they stay the safe
behaviour until a design replaces them. Nothing below replaces them.

### Knowing what you are approving [P2][M2]

A decision only counts as meant if the user knows what they are deciding. **[Call]:**

- **The bridge gives the voice model a spoken description of the tool call,** built from the tool
  input it already receives in the permission hook, within the 500-token append: for a command, its
  words and what it touches; for an edit, the file in words and the size and kind of change; for a
  push or a delete, what would be replaced or removed. Claude cannot supply this, since it is
  blocked waiting for the answer. The voice model answers "what exactly?" from it.
- **The ask says whether it can be undone** when the bridge can tell (a read, a test run and a local
  edit can; a push, a publish or a delete cannot). When it cannot tell, it says nothing rather than
  guessing [P4].
- **[Call], optional:** in no-screen mode the skill asks Claude to say, before a step it expects to
  need permission, what it is about to do and why. The user then hears the reason from Claude, not
  only the bridge's description. Costs a `say` per such step.

### Speech that is not a decision [P2] **[Unverified]**

Away from the desk, more speech around the call is not meant for it: a passer-by, the user talking
to a neighbour or a dog, wind noise. Today's safeguards still apply: the voice model approves only
after a clear answer to the question it just asked, and keeps asking when the answer is unclear.
How often a stray "yes" from someone nearby would be taken as an answer is unknown until it is
tried on a real walk. Options if it proves a problem, for decision 4:

- **Keep today's behaviour** (the user answers in their own words; the voice model speaks the
  codeword phrase).
- **The user says the codeword.** The voice model asks "say 'harbor' to approve" and speaks the
  approval phrase only after hearing it. Bystanders do not know the word. It is still the voice
  model's phrase the bridge acts on, so the invariant holds. Costs a little friction on every
  approval.
- **Read-back for actions that cannot be undone:** "To confirm: push and replace the branch?" then
  the verdict. Costs a turn on the riskiest actions only.

A replacement for the trigger phrases (for example a structured verdict from the voice model rather
than a sentence in its speech) is possible in principle; I do not propose it here. It would need its
own design, and the phrases are not what makes no-screen calls hard.

### When nobody answers [M2]

Every path that ends a held permission today ends in Claude Code's terminal dialog (gap 6). In
screen mode that is right. In no-screen mode it stalls the work until the user is home. Options,
for decision 3:

- **a. Today's behaviour:** the dialog decides. Nothing runs without consent, but the session waits,
  possibly for hours, and the voice model can only say so.
- **b. Deny, with a reason Claude can act on:** "The user is away from the screen and did not
  answer; carry on with what you can and ask again by voice." Nothing runs without consent, the
  session keeps working, and the question comes back when the user is listening. Costs: Claude may
  route around the denied step in ways the user would not choose, and a re-ask could nag.
- **c. Hold longer:** keep asking at intervals. Bounded by the permission hook's timeout in the
  plugin's `hooks.json` (70 seconds today); raising it is a plugin release and holds Claude longer,
  which sits against "the bridge never blocks Claude Code". Whether Claude Code allows a much
  longer hook timeout is **[Unverified]**.

**Recommendation [Call]: b in no-screen mode, a in screen mode.** It is the conservative choice
(nothing runs unapproved) that also keeps the session moving.

Two related paths would change with it: a second permission while one is held could wait its turn
rather than fall through to the terminal; and a permission that arrives while no call is up (a
drop) would follow the same no-screen rule and be raised again in the catch-up.

## 5. Surviving a dropped connection [M2]

### Rejoining without the laptop

A phone link carries one call and only the laptop can mint one (gap 8). That was a deliberate
security choice in the mailbox design: its anti-goals include "a link that works for more than one
call", and long-lived device pairing is an explicit non-goal of that cut. Options, for decision 6:

- **a. No rejoin away from the laptop.** As today. The milestone's "surviving a dropped connection"
  then covers only the laptop page.
- **b. A rejoin link handed out with each call.** When the bridge answers a phone's offer, it also
  mints a second single-use link and sends it to that phone over the sealed answer, valid for a
  short window after the call ends. The phone page offers "Rejoin" with it. Each link is still good
  for one call; the chain ends when a window passes unused. Costs: a link now leads to a chain of
  calls, so a leaked page state is worth more; the phone holds a key it did not hold before.
- **c. Device pairing.** A phone paired once with the laptop can start calls at will. The most
  convenient; the largest security design, and the one the mailbox design deferred.

**Recommendation [Call]: b**, with a window measured in minutes, because it keeps "one link, one
call" and the laptop's minting role, and covers the commonest drop: a short loss of signal. [P7]
bears on this; c should wait for its own design.

**[Unverified]:** whether a phone switching between Wi-Fi and cellular recovers on its own. The page
treats WebRTC "disconnected" as unstable and waits, and "failed" as the end of the call; an ICE
restart is not attempted. A rejoin covers what recovery does not.

### Knowing what happened while you were gone [P4][M2]

**[Call]:**

- **The bridge keeps a short record of what happened with no call up:** each `say` Claude made, each
  turn that ended and whether it spoke, each request that did not reach the session, and a
  permission waiting for an answer. Only texts Claude passed to `say` are quoted; everything else is
  the bridge's own facts, so "Only `say` text is spoken" holds.
- **The rejoin briefing uses it.** In no-screen mode the voice model is told to open with a short
  catch-up ("While you were gone I finished … I'm waiting on your OK to …"). In screen mode it is
  told the facts but not asked to announce them, as today, since the user can read the terminal.
  Which of these to do, and in which mode, is decision 5.
- **The briefing stops promising a result that may not come** (gap 11): it says what is known, and
  "still working" only while a turn is in fact open.
- **`say` tells Claude when no call is up** (gap 10): a new outcome alongside "Sent to the voice
  agent", such as "No call is up; held for when the user is back." On both the MCP tool and
  `vox say`, from the one shared schema. This one also serves screen mode and the Daily driver
  milestone's "knowing you can trust what you hear".

### While the line is unstable [Unverified]

On the phone, the page's "unstable" state is shown but not heard, and a user without a screen hears
only silence. A soft audible cue on the phone page when the connection becomes unstable and when it
recovers would tell them to wait rather than repeat themselves. Whether the browser can play
audio locally while WebRTC is reconnecting needs trying on a phone.

## 6. What can ship first [P13]

Each release is usable on its own, and each makes no-screen calls better without making screen
calls worse. The order is my recommendation; the maintainer sets priority.

| Release                       | What it is                                                                                                                                                                                                                              | What a user gets                                                                                                   | Costs and risks                                                                                                                                                                      |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1. Phone calls describe aloud | The bridge sets no-screen mode for phone-link calls (option A). The envelope gets the mode line, the voice instructions and the turn-end message stop pointing at the screen for those calls, and the skill gets its no-screen section. | On the phone, results are described in words instead of "it's in the terminal"; diffs can be heard in layers.      | Phone-at-the-desk calls get longer replies. The laptop path is unchanged, so the kitchen-with-headset case is still wrong until release 4. Prompt changes need trying on real calls. |
| 2. Honest about a drop        | The `say` outcome for no call; the record of what happened with no call up; the briefing that stops promising and, in no-screen mode, opens with a catch-up.                                                                            | After a drop and a new call, the user hears what finished and what is waiting. Claude knows when it was not heard. | A small contract change to `say` on both agent surfaces. A catch-up adds a few seconds to the start of a resumed call.                                                               |
| 3. Permissions by ear         | The spoken description built from the tool input; "can it be undone"; no dead end in no-screen mode (decision 3); a second permission waits its turn in no-screen mode.                                                                 | Approvals the user understands, and a walk where a permission does not freeze the work.                            | Denying on no answer changes what Claude does in that case; it may work around a step. Longer permission asks.                                                                       |
| 4. Say where you are          | The spoken mode switch both ways (option E), shown on the page and the band and reported by `vox doctor`.                                                                                                                               | Laptop-page calls away from the desk work too; phone-at-the-desk calls can be shortened.                           | Two more exact phrases for the voice model. A mode the user forgot they set.                                                                                                         |
| 5. Rejoin from the phone      | Depends on decision 6. With option b, the rejoin link and a Rejoin button on the phone page.                                                                                                                                            | A dropped phone call can be rejoined anywhere within a few minutes.                                                | Changes the mailbox security model; needs its own security review and an update to the mailbox design and `docs/phone-link.md`.                                                      |

Release 2's `say` outcome and the briefing fix are useful in screen mode too, and small. They could
ride with the Daily driver work if the maintainer wants (decision 8).

### An option, not a commitment: presenting something

The maintainer raised redesigning the retired whiteboard (the early `present` tool that showed
Markdown and Mermaid on the companion page) so an agent can present something, including on a phone.
It does not belong to no-screen mode, which assumes no screen, but it adds a third situation: a
small screen the user can glance at (phone in hand at a bus stop). If pursued, it needs its own
design. What it would touch, so the cost is visible:

- It is an agent capability, so it lands on both the MCP server and `vox` with one schema
  (the parity invariant).
- To reach the phone, the content would travel either over the call's data channel, which passes
  through OpenAI, or through the mailbox bucket, sealed; today neither carries project content
  beyond speech. That bears on [P7] and the phone link's security model.
- It would want a third mode, "glanceable", and the mode design above should not rule that out.
  Holding the mode as one value the bridge owns, rather than a yes/no flag spread through prompts,
  leaves room for it.

**Recommendation [Call]:** not now; revisit after releases 1 to 3 show what is still hard by ear.

## Preferences: a dependency, not part of this design

Several choices here are ones people may reasonably want differently [P5]: the starting mode for
each path, how much detail a no-screen reply carries, whether approvals need the codeword spoken,
read-back for actions that cannot be undone, what happens to an unanswered permission, the rejoin
window. This document does not design any of them as preferences. Nothing user-customizable is
built until the separate preferences design is written and approved. Until then, each release
ships one fixed behaviour, chosen to lean conservative, and the maintainer's decisions below are
about that fixed behaviour. The bridge-owned mode value is the one structural choice that would make
later preferences easy; it adds nothing a user can configure.

## Invariants in `AGENTS.md` this would touch

- **Consent comes only from the voice model's trigger phrases.** Kept. Two new phrases (mode
  switch) are added to the set the bridge recognises; they grant nothing. The "user says the
  codeword" option keeps the bridge acting only on the model's phrase.
- **Only `say` text is spoken.** Kept: the catch-up quotes only `say` texts and the bridge's own
  facts. The unspoken-briefing option (section 3) would touch it and is not proposed.
- **MCP and CLI have parity.** The new `say` outcome lands on the MCP tool and `vox say` together,
  from the shared schema, with tests on both, and `bin/vox`'s copy of the result strings changes
  with them. The mode adds no agent capability: Claude reads it in the envelope. A presenting tool
  would need both surfaces.
- **The bridge never blocks Claude Code.** Recommendation b for unanswered permissions moves towards
  it (Claude is unblocked sooner); option c (holding longer) moves against it.
- **Loopback only** and **Secrets stay on the laptop.** Unchanged by releases 1 to 4. The rejoin
  link (release 5) carries another single-use key to the phone through the sealed answer; no secret
  reaches the bucket or the page. It changes the mailbox design's "one link, one call" anti-goal
  into a chain of single-use links, which is a design discussion in its own right.
- Hooks in every session, MCP-or-CLI setup choice, 0.x, no hardcoded versions: unaffected.

## Open questions

All **[Unverified]**; each needs a real call to settle.

1. Does the voice model reliably follow a mid-call mode append that contradicts nothing in its base
   instructions, and how quickly?
2. How often does background speech outdoors get taken as an answer to a permission question?
3. Does a phone call survive a Wi-Fi to cellular handover without a rejoin, and how long is the
   silence?
4. What is the longest hook timeout Claude Code honours for the permission hook?
5. How long does a layered diff review take by ear for a typical change, and is the round trip per
   layer acceptable?
6. Is "can it be undone" derivable from the tool input reliably enough to say aloud, or should the
   ask leave it out more often than this document assumes?

## Decisions for the maintainer

1. **Starting mode for each call path.**
   - a. Phone means no screen, laptop page means screen. A phone at the desk gets longer replies; a
     laptop call away from the desk stays wrong until the user says so (from release 4).
   - b. Always start in no-screen mode. Never strands anyone; every desk call is wordier until the
     user says they can see.
   - c. Always start in screen mode. Today's experience at the desk; the phone stays broken until
     the user speaks up.

   **Recommend a.** It is right for the commonest use of each path, and the expensive error has a
   one-sentence fix.

2. **How the mode changes during a call.**
   - a. Spoken only, confirmed aloud. Works by ear; the user must remember.
   - b. Spoken, plus a control on the laptop page. Adds a visible switch for the person at the desk.
   - c. Also automatic signals (page visibility, terminal typing). Less to remember; wrong in the
     commonest desk case, and switches the user did not ask for.

   **Recommend a for release 4**, b if desk users ask for it; not c.

3. **An unanswered permission when the user has no screen.**
   - a. The terminal dialog decides (today). Safe; the work stalls until the user is home.
   - b. Deny with a reason, and Claude asks again by voice later. Safe; the work continues; Claude
     may route around the step.
   - c. Hold longer and keep asking. Fewer re-asks; blocks Claude longer and needs a plugin release.

   **Recommend b in no-screen mode, a in screen mode.**

4. **How strong spoken consent must be away from the desk.**
   - a. As today: the user answers in their words, the voice model speaks the codeword phrase.
   - b. The user must say the codeword. Bystanders cannot approve; a little friction every time.
   - c. a, plus a read-back for actions the bridge knows cannot be undone.

   **Recommend a for release 3**, and decide on b or c once real outdoor calls show whether stray
   approvals happen.

5. **The catch-up after a drop.**
   - a. Spoken automatically on rejoin in no-screen mode only; in screen mode the voice knows but
     does not announce.
   - b. Spoken automatically in both modes. Simplest rule; desk users hear what they could read.
   - c. Only when the user asks. Quietest; a user who does not think to ask misses it.

   **Recommend a.**

6. **Rejoining from the phone without the laptop.**
   - a. Not supported. Simplest and most secure; a dropped walk call is over.
   - b. A single-use rejoin link handed to the phone with each call, valid for a few minutes. Covers
     short drops; a chain of links instead of one.
   - c. Device pairing. Rejoin any time; a large security design.

   **Recommend b**, after its own security review.

7. **A presenting surface (the whiteboard redesign).**
   - a. Not now. Revisit after releases 1 to 3.
   - b. Write its design next to this one. Earlier glanceable output on the phone; competes with
     this milestone for attention.

   **Recommend a.**

8. **Whether the small honesty fixes ride with Daily driver.** The `say` outcome for "no call up"
   and the briefing that stops promising a result serve both milestones.
   - a. Ship them with Daily driver work. Users get them sooner; this milestone starts smaller.
   - b. Keep them in release 2 here. Cleaner milestone boundaries.

   **Recommend a.**
