# Calls without a screen

Status: approved design direction, with Mike's consequence-graded playback addition recorded below.
Mike accepted the eight settled choices on 2026-11-07 and approved the design with the addition on
2026-11-09 (D14, narrowed by D15). Design revisions require independent adversarial review;
merge authority remains with the maintainer. Design approval authorizes no implementation. The
Daily driver milestone comes first. No code changes accompany this document.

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
for Claude and for the voice model, how decisions by ear stay safe, what can ship first, and the
eight choices Mike has settled, plus consequence-graded playback in both modes.

## How to read this

Proposals and accepted direction are distinguished by where they come from:

- **[P1]** … **[P13]**: follows from that product principle.
- **[M2]**: follows from the Nothing to look at milestone.
- **[Framing]**: from the maintainer's framing above.
- **[Call]**: a design recommendation, still proposed unless a decision below explicitly accepts it.
- **[Decided N]**: Mike's accepted choice on 2026-11-07, recorded in decision N at the end. These
  choices retain their recorded scope; design approval does not settle mechanisms still marked
  proposed, empirical unknowns or implementation authority.
- **[Playback]**: Mike's accepted addition on 2026-11-09 (D14, narrowed by D15), recorded in
  section 4 and after the eight choices. D15 supersedes universal decision echo and playback
  during the act: consequential decisions are played back before acting so the user can stop them.
- **[Unverified]**: reasoning about how a real call behaves. This was written without a bridge,
  microphone or API key, so nothing about live audio, the voice model's compliance or a phone on a
  real network was tried.

Two words used throughout: **screen mode**, where the user can see the Claude Code session (the
terminal or desktop app), and **no-screen mode**, where they cannot. The mode is about the user's
situation, not the device: a laptop page with a headset in the kitchen is no-screen; a phone at the
desk used as a headset is screen mode.

## Where the product assumes a screen today

The original inventory came from reading `main` at d94e64c. Gap 10 and its consequences below
are updated against `main` at 4058437: the truthful `say` outcome shipped in
[PR #19](https://github.com/mike-north/agentvox/pull/19) (1e18d03), while gap 11 remains in
`src/core/recap.ts`. The other rows retain the original analysis; they are not a new live-call
audit. Paths are relative to the server package unless they say otherwise.

| #   | Where                                                                                        | What it assumes                                                                                                                                                                                                                                                                                                                                                               | Effect when the user cannot see                                                                                                                                                                                      |
| --- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Request envelope, `src/claude/envelope.ts` (`REPLY_LINE`)                                    | "Code, paths, lists and long output stay in the terminal."                                                                                                                                                                                                                                                                                                                    | Claude puts the substance where the user cannot reach it and speaks a pointer to it.                                                                                                                                 |
| 2   | Voice instructions, `src/openai/prompt.ts`                                                   | "Keep every spoken turn short; the screen and the terminal carry the detail." Claude Code is described as showing "anything long or visual … in the terminal". Long output is summarised and "the detail is on screen or in the terminal".                                                                                                                                    | The voice model tells the user to look somewhere they cannot.                                                                                                                                                        |
| 3   | `voice-etiquette` skill (plugin directory, `skills/voice-etiquette/SKILL.md`), rules 3 and 4 | Visual material goes in the terminal; `say` points at it ("the diagram is in the terminal"). Rule 6 already says the user "may not be looking".                                                                                                                                                                                                                               | Same as 1. Rule 6 is the one place that already allows for no screen, and only for questions Claude asks.                                                                                                            |
| 4   | Nothing                                                                                      | No signal anywhere tells Claude or the voice model whether the user can see. The bridge knows which path a call came in on (`media` for the laptop page, `remote-media` for the phone, `src/server.ts`) but uses it only to word log lines.                                                                                                                                   | Neither side can adapt even if it wanted to.                                                                                                                                                                         |
| 5   | Permission ask, `src/core/delegation-router.ts` and `permissionInstructions` in `prompt.ts`  | The voice model is given a one-line description (`describeToolRequest` in `src/claude/hooks-receiver.ts`: "run `<command>`" cut to a summary length, "edit src/foo.ts" with nothing about the change) and told not to read commands out. Claude itself is blocked inside the permission hook while the question is asked, so it cannot explain either.                        | The user is asked to approve something they can only half hear. "What exactly is the change?" has no answer.                                                                                                         |
| 6   | Every way a held permission ends without a spoken verdict, in `delegation-router.ts`         | After 60 seconds, when a second permission arrives while one is held, when one arrives while no call is up, when the call ends, or on a terminal permission notice, the permission is released to Claude Code's own dialog and the voice model says "the permission prompt is now shown in Claude's terminal" or "Claude is waiting for a permission answer in the terminal." | A dead end. Claude Code waits at a dialog nobody can see until the user is back at the desk; the work stalls for the rest of the walk.                                                                               |
| 7   | Turn end without a `say`, `delegation-router.ts`                                             | "The full answer is in the terminal. It begins: …"                                                                                                                                                                                                                                                                                                                            | The voice model can offer only the first 300 characters of an answer it was told lives on screen.                                                                                                                    |
| 8   | Dropped call, phone path, `docs/phone-link.md` and the mailbox design                        | A phone link carries one call and is minted only on the laptop (`vox link` or the page's button). After a drop the phone page disables Start and asks the user to "ask the laptop for a fresh link".                                                                                                                                                                          | Away from the laptop, a dropped phone call cannot be rejoined at all.                                                                                                                                                |
| 9   | Dropped call, results, `delegation-router.ts` (`onVoiceEnded`, `#outlivedCall`)              | When a call ends, its requests in flight are marked as outliving it and "nothing more about them is spoken, in this call or the next": no acknowledgement, no progress, no "finished without a spoken summary", no "it did not reach Claude".                                                                                                                                 | After a drop and rejoin, the user may never hear how the request they made just before the drop ended.                                                                                                               |
| 10  | Dropped call, `say`, `src/claude/adapter.ts` and contracts `tools.ts`                        | **Fixed:** a refused live handoff returns `no-live-call` on MCP and CLI: "Not spoken: no live call could accept this reply; nobody heard it. Put your reply in the terminal." `sent` means a transport handoff, not confirmed audio playout.                                                                                                                                  | Claude is told to answer in the terminal. This does not retain or queue the reply for the next call; the catch-up record remains proposed.                                                                           |
| 11  | Rejoin briefing, `src/core/recap.ts`                                                         | Still promises "work from the last request is still in progress; its result will arrive as commentary", and asks the voice model not to announce anything.                                                                                                                                                                                                                    | Gap 10's fix makes `say` honest but does not fix this promise. Work completed during the gap is not included, and outlived-call suppression (gap 9) means a result is not guaranteed to arrive. Also a [P4] problem. |
| 12  | Voice instructions are fixed for the call, `buildInstructions` in `prompt.ts`                | The Live API does not allow changing a session's instructions after it starts; later changes are appends, each under 500 tokens.                                                                                                                                                                                                                                              | Not a bug, but a constraint: anything mode-specific that can change mid-call must be an append, and the base instructions must not contradict it.                                                                    |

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
> **Voice:** I'll approve replacing the remote branch with this draft.
>
> _(Before the verdict, the user can still correct what was understood.)_
>
> **Voice:** Approving harbor.

The ask says what, where and whether it can be undone. The user can ask about it, and the voice
model can answer from a fuller description the bridge gives it (see section 4). After the user
answers, the plain playback precedes the unchanged codeword verdict **[Playback]**. It does not
ask for a second answer or grant permission itself. If nobody answers,
the permission goes to the terminal dialog in either mode **[Decided 3]**. The work may wait until
the user can answer there; describing aloud does not change the permission policy.

### A dropped connection

The phone loses signal under trees for about a minute, during which Claude finishes the work.

**Today:** the call ends. On the phone, Start is disabled and the page asks for a fresh link from
the laptop, which is at home. If the user were on the laptop page instead and started a new call,
the voice model would greet them as if nothing happened and wait for a result that, per gaps 9 to
11, never comes.

**Target [M2][P4]:**

> _(within the short rejoin window, the user taps Rejoin on the phone page)_
>
> **Voice:** Back. While you were gone I finished the retry change and the tests pass. The push
> is waiting for a permission answer in the terminal.

Three things make that possible, all developed in section 5: a way to rejoin without the laptop,
a record of what happened while no call was up, and a catch-up spoken first when the user is
without a screen **[Decided 5, 6]**. The example assumes Claude supplied the completion and test
facts through `say`, and the bridge knows the permission fell through to the terminal; it does not
promise that a new call takes that permission back. At the desk the catch-up is not announced, but
"what happened while I was gone?" asks for it in either mode.

## 2. How the system knows which mode it is in

### What a wrong guess costs

The two errors are not symmetrical. **[Call]**, from [P1] and [P3]:

- **Assuming a screen when there is none** fails the user: results point at a terminal they cannot
  see, and the user must guess what to ask. The separate permission policy deliberately leaves
  unanswered permissions at the terminal in both modes; a correct mode does not remove that wait.
- **Assuming no screen when there is one** wastes time: replies carry facts the user could have
  read, and permission asks are wordier. It is irritating, against [P3], but recoverable in one
  sentence ("I can see the screen").

Describing aloud is the cheaper error in this analysis. Mike accepted path-based defaults
**[Decided 1]**: phone-link calls start in no-screen mode, laptop-page calls in screen mode. The
user corrects the guess by saying so; release 4 adds that switch and visible controls together.

### Options

| Option                         | How it works                                                                                                                                                                      | What it gets wrong                                                                                                                                                                                                                                                                                                                  |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. The call path implies it    | A call from a phone link starts in no-screen mode; a call from the laptop page starts in screen mode. The bridge already knows the path.                                          | The phone at the desk as a headset gets over-described (cheap error). The laptop page with a headset while cooking gets screen mode (expensive error), and nothing corrects it. It also never notices the user walking away mid-call.                                                                                               |
| B. The user says so            | "I'm stepping away" or "I'm back at my desk". The voice model recognises it and switches.                                                                                         | Needs a starting mode anyway. Users forget to say it, so the expensive error survives whenever they forget on the laptop path. Misrecognition is possible but harmless: the voice model says which mode it switched to, and the user corrects it.                                                                                   |
| C. A page or terminal signal   | The laptop page's visibility or focus, or recent typing in the Claude Code session (a prompt that is not a spoken request means someone is at the keyboard).                      | The page is not the screen that matters: the user watches the terminal with the page hidden behind it, so page visibility says "no screen" exactly when they are watching. Typing proves presence but silence does not prove absence; a user reading the terminal types nothing. A browser cannot see screen lock or display sleep. |
| D. Always describe aloud       | No mode at all: every call behaves as no-screen.                                                                                                                                  | At the desk, every reply is longer than it needs to be, every call, against [P3]. Simplest to build and never strands anyone.                                                                                                                                                                                                       |
| E. Path, then the user (A + B) | The path sets the starting mode; the user can change it at any time by saying so; the voice model confirms each change aloud in a few words; the page and the band show the mode. | Inherits A's expensive error on the laptop path until the user speaks up. Less than A, because one sentence fixes it and the voice model is told the mode can change.                                                                                                                                                               |

**Accepted direction [Decided 1, 2]: E, extended with a current-mode toggle on both the band
(desktop app and terminal) and the call's web page.** Spoken changes are confirmed aloud; this
remains required even when a mode change is easy to undo. Consequence-graded playback does not
remove that settled confirmation. The spoken switch and both visible controls ship together in release 4. There is no automatic
switching. C remains a rejected option: page visibility is wrong when the terminal is watched
behind a hidden page, and a switch the user did not request may go unnoticed. The original
recommendation to start with spoken-only switching is superseded by Mike's request for both
visible controls.

For example, a phone call starts in no-screen mode. In release 4, "I can see the screen" switches
it to screen mode with an aloud confirmation, and the band (desktop or terminal) and page show
screen mode. A user can also change it with either toggle. Hiding the page or pausing typing does
not change it. This is an expected-behaviour example, not evidence of voice-model reliability.

### Where the mode lives [Call]

- The bridge holds the mode for the current call: one value, set when the call starts from the
  path, changed by the user. It is part of the bridge's state, so the page and the band can show it
  and `vox doctor` reports it. In release 4, the band on both desktop and terminal and the call's
  web page each show the current mode and let the user change it; these are user controls, not
  presence detectors **[Decided 2]**.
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

**Both modes [Playback]:** the voice instructions, request envelope and `voice-etiquette` guidance
carry section 4's consequence-graded playback rule for the voice model and Claude answering voiced
requests. The screen-mode entries below retain today's detail policy with that explicit exception;
permission verdicts also gain pre-act playback. These are design release 1 changes, not shipped
behaviour. Fuller no-screen permission descriptions remain in release 3.

|                    | Screen mode                                          | No-screen mode **[P1][M2], wording [Call]**                                                                                                                                                                                                                                                                           |
| ------------------ | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request envelope   | As today, plus a line: the user can see the session. | A line saying the user cannot see a screen: describe aloud whatever they need to understand and decide; never answer with only a pointer to the terminal; still write the full detail in the terminal for later.                                                                                                      |
| `voice-etiquette`  | As today.                                            | A no-screen section: lead with the outcome; say counts before items ("three files", "two failing tests"); name things as words, not paths or identifiers; describe a diff by intent and effect, layered as in section 1; describe a diagram's shape in words; end with what the user can ask next when there is more. |
| Voice instructions | As today.                                            | The base instructions stop saying the screen carries the detail; they say the user may or may not be able to see the terminal and that they will be told which. The mode append says: do not refer the user to the screen; offer to go deeper; ask for the decision in words; read numbers and names naturally.       |
| Permission asks    | As today.                                            | Fuller description and consequences stated (section 4). Unanswered permissions go to the terminal dialog, as in screen mode [Decided 3].                                                                                                                                                                              |
| Turn end, no `say` | As today.                                            | The voice model is not told "the full answer is in the terminal"; it is told Claude finished without a spoken summary and to offer to ask Claude for one, which is a new spoken request.                                                                                                                              |

The envelope's closing line is, by its own module comment, free to change without a plugin release:
the band never matches it. The skill does ship in the plugin, so its guidance needs a plugin
release. Release 1 includes both-mode playback in the envelope and voice instructions and the
corresponding skill guidance; an envelope-only change must not be described as the whole delivery.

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

### Play consequential decisions back before acting [Playback][P2][P4]

When the voice model, or Claude answering a voiced request, takes the user's speech as a decision
that is irreversible, public or hard to undo, it must briefly say in plain words what it understood
will happen **before the act**, while the user can still stop or correct it. This applies in screen
and no-screen modes. Consequence determines the need for playback; examples include releasing a
version, merging a PR, permitting a tool use, bypassing a review, hanging up or replacing a call,
and stopping work. These examples are not a fixed allowlist.

Brainstorming, exploring options and ordinary product discussion are not echoed. The rule is not
universal confirmation of every utterance or choice. Choice 2's spoken mode-change confirmation
remains required independently; it is not removed by this consequence boundary.

Playback exposes the interpretation [P2] and the intended action [P4], not a claim that it already
succeeded. It adds speech and time [P3][P9], especially noticeable at the desk. Keep it short and
specific to the consequence. The agent taking the decision states what it will do: for a tool
permission, the voice model plays back the permission it understood; Claude plays back a merge
decision it takes from a voiced request. This does not require both to echo the same decision.

Playback follows the user's decision and precedes the consequential action or the trigger that
causes it. It adds no confirmation turn, new consent gate, protocol or agent capability. Today's
clear user answer and exact voice-model trigger phrases, including the pending permission's
codeword, remain required **[Decided 4]**. Plain playback neither grants permission nor replaces
those phrases. A permission ask before the user's answer is not playback of that answer, and a
completion announcement after acting is too late. This design specifies the opportunity to correct;
it does not claim that real-call timing or model compliance has been verified.

Expected-behaviour examples for later implementation review (illustrative words, not new triggers):

| Situation                                                          | Expected speech and ordering                                                                                                                      | Boundary checked                                                                                       |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| In either mode, the user tells Claude by voice to merge a PR       | Claude says through `say`, "I'll merge that PR into main," before attempting the merge, leaving the user able to stop it.                         | Claude, both modes, public consequence; playback is not a success report or merge authority by itself. |
| In either mode, the user clearly permits replacing a remote branch | The voice model says, "I'll approve replacing the remote branch with this draft," before today's exact codeword verdict and before the tool runs. | Voice model, both modes, prior user answer; the original consent mechanism still decides.              |
| In either mode, the user decides to hang up or replace the call    | The voice model briefly states which call will end before the existing action trigger, while correction is still possible.                        | Call-ending playback cannot be deferred until the user can no longer hear it.                          |
| In either mode, the user decides to stop work or bypass a review   | The agent taking that decision states what work will stop or which review will be bypassed before acting, subject to existing authority.          | Consequence includes lost work or assurance; the examples do not grant authority to bypass review.     |
| The user asks whether a release or merge might be a good idea      | Discuss the options without a decision playback or action.                                                                                        | Mentioning a consequential action while brainstorming is not a decision to perform it.                 |
| The user asks for ordinary product exploration                     | Explore without echoing each suggestion or option.                                                                                                | Discussion stays quiet; no universal echo policy.                                                      |

Review must check the same consequence rule for both agents in both modes, including a
consequential decision outside these examples. These semantic examples guide future tests; they
are not executable tests or evidence of live audio behaviour. Release 1 carries playback in the
existing instruction work; release 4 still carries mode switching and its confirmation.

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
tried on a real walk. **[Decided 4]: keep today's consent behaviour for now, and revisit it in
[issue #27](https://github.com/mike-north/agentvox/issues/27).** That settles the current choice,
not the empirical question. The options retained for that later review are:

- **Keep today's behaviour** (the user answers in their own words; the voice model speaks the
  codeword phrase).
- **The user says the codeword.** The voice model asks "say 'harbor' to approve" and speaks the
  approval phrase only after hearing it. Requiring the word could reduce stray approvals; that needs real-call verification. It is still the voice
  model's phrase the bridge acts on, so the invariant holds. Costs a little friction on every
  approval.
- **A second confirmation turn for actions that cannot be undone:** "To confirm: push and replace
  the branch?" with another user answer before the verdict. This stronger-consent option remains
  deferred. The accepted [Playback] rule instead states the understood decision before the act
  without requiring another answer; it does not select this option.

A replacement for the trigger phrases (for example a structured verdict from the voice model rather
than a sentence in its speech) is possible in principle; I do not propose it here. It would need its
own design, and the phrases are not what makes no-screen calls hard.

### When nobody answers [M2]

Every path that ends a held permission today ends in Claude Code's terminal dialog (gap 6). This
remains the policy in both modes, accepting that no-screen work can stall until the user is home.
The alternatives considered for decision 3 were:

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

**Accepted direction [Decided 3]: a in both modes.** Mike chose to leave the terminal dialog in
charge because denying could teach the terminal agent that it should not do the thing, rather
than merely telling it that the user did not answer. The original recommendation was b in
no-screen mode to keep the work moving; that recommendation is superseded. Its rationale and
costs above explain the alternative, not the accepted policy.

This preserves the same fallback when a second permission arrives while one is held, when no
call is up, or when a call ends. No new permission queue, mode-specific denial or extended hold is
proposed. A catch-up can state that permission is waiting at the terminal; it does not approve it
or move the answer back into the call. The accepted cost is that work may wait until the user can
reach the terminal.

## 5. Surviving a dropped connection [M2]

### Rejoining without the laptop

A phone link carries one call and only the laptop can mint one (gap 8). That was a deliberate
security choice in the mailbox design: its anti-goals include "a link that works for more than one
call", and long-lived device pairing is an explicit non-goal of that cut. The alternatives
considered for decision 6 were:

- **a. No rejoin away from the laptop.** As today. The milestone's "surviving a dropped connection"
  then covers only the laptop page.
- **b. A rejoin link handed out with each call.** When the bridge answers a phone's offer, it also
  mints a second single-use link and sends it to that phone over the sealed answer, valid for a
  short window after the call ends. The phone page offers "Rejoin" with it. Each link is still good
  for one call; the chain ends when a window passes unused. Costs: a link now leads to a chain of
  calls, so a leaked page state is worth more; the phone holds a key it did not hold before.
- **c. Device pairing.** A phone paired once with the laptop can start calls at will. The most
  convenient; the largest security design, and the one the mailbox design deferred.

**Accepted direction [Decided 6]: b**, with a single-use link valid for a window measured in
minutes after the drop, gated on its own security review. This covers a short loss of signal
while preserving the laptop's minting role. Today the link carries trust, not the phone itself;
lasting device trust would be pairing. Option c waits for a later design. The proposed sealed
answer and link-chain mechanism above is still subject to that review, not approved merely by
accepting the short-window choice. The exact window remains to be specified in that review. [P7]
requires the security trade-off to be explicit.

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
  catch-up ("While you were gone I finished … Permission is waiting in the terminal …"). In screen
  mode it is told the facts but not asked to announce them, as today, since the user can read the terminal.
  **[Decided 5]:** the user can also ask for the catch-up in either mode, including at the desk.
  Automatic catch-up is for no-screen rejoin only; the on-demand path is available in both.
- **The briefing stops promising a result that may not come** (gap 11): it says what is known, and
  "still working" only while a turn is in fact open.
- **`say` already tells Claude when no live call accepts it** (fixed gap 10): `no-live-call` tells
  it nobody heard the reply and to put it in the terminal, on both MCP and CLI from the shared
  contract. This is shipped behaviour, not release 2 work, and does not promise storage or later
  playback. The no-call record above remains a separate proposal, with no storage or replay
  design specified here.

**[Decided 8]:** the honesty fixes belong with Daily driver. Gap 10 has shipped; gap 11's briefing
fix remains next. It must state known facts, say "still working" only while a turn is open, keep
screen-mode rejoin quiet, and make known completion facts available when asked. It must not claim
the proposed no-call record or no-screen mode already exists. This draft revises intent only; it
does not implement that fix.

### While the line is unstable [Unverified]

On the phone, the page's "unstable" state is shown but not heard, and a user without a screen hears
only silence. A soft audible cue on the phone page when the connection becomes unstable and when it
recovers would tell them to wait rather than repeat themselves. Whether the browser can play
audio locally while WebRTC is reconnecting needs trying on a phone.

## 6. What can ship first [P13]

Each numbered design release is usable on its own. Release 1 also adds consequential playback
in screen mode, accepting extra speech so a mistaken decision can be corrected before action.
These are future design increments, not npm version numbers or shipped features; release 1 does
not mean npm 0.4.0. The order is my recommendation; the maintainer sets priority.

| Release                                                                        | What it is                                                                                                                                                                                                                                                                                                                                                             | What a user gets                                                                                                                                                                                         | Costs and risks                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Phone calls describe aloud; consequential decisions play back in both modes | The bridge sets no-screen mode for phone-link calls (option A). The envelope gets the mode line, the voice instructions and the turn-end message stop pointing at the screen for those calls, and the skill gets its no-screen section. The voice instructions, envelope and skill also carry pre-act consequential playback for both agents in both modes [Playback]. | On the phone, results are described in words instead of "it's in the terminal"; diffs can be heard in layers. In either mode the user hears the consequential decision understood before it is acted on. | Phone-at-the-desk calls get longer replies. Laptop calls gain playback and its speech/time cost; their screen-detail policy otherwise stays, so the kitchen-with-headset case is still wrong until release 4. No extra consent turn is added. Prompt compliance and correction timing need trying on real calls. |
| 2. Honest about a drop                                                         | The proposed record of what happened with no call up; a factual briefing with automatic catch-up on no-screen rejoin and on-demand catch-up in either mode. Excludes the already-shipped `say` outcome; the gap 11 honesty fix belongs with Daily driver [Decided 5, 8].                                                                                               | After a drop and a new call, the user can hear what is known to have finished and what is waiting; at the desk, they ask for it.                                                                         | The record remains proposed and needs design before implementation. Automatic catch-up adds seconds to no-screen rejoin; no replay guarantee comes from `no-live-call`.                                                                                                                                          |
| 3. Permissions by ear                                                          | The spoken description built from tool input and "can it be undone" when known. Today's spoken consent stays, with review in issue #27; unanswered permissions still go to the terminal dialog in both modes [Decided 3, 4].                                                                                                                                           | Approvals the user can understand by ear.                                                                                                                                                                | Longer permission asks. Work can still wait at the terminal until the user returns; no denial or second-permission queue is added.                                                                                                                                                                               |
| 4. Say where you are                                                           | Spoken switching both ways, confirmed aloud, plus a toggle showing the current mode on both the band (desktop app and terminal) and the call's web page, shipping together; no automatic switching [Decided 2]. `vox doctor` reports the mode.                                                                                                                         | Laptop-page calls away from the desk work too; phone-at-the-desk calls can be shortened by speech or a visible control.                                                                                  | Two exact phrases for the voice model and controls on each surface. A mode the user forgot they set.                                                                                                                                                                                                             |
| 5. Rejoin from the phone                                                       | A single-use rejoin link valid for minutes after the drop and a Rejoin button, gated on a separate security review [Decided 6]. Device pairing is a later design.                                                                                                                                                                                                      | A dropped phone call can be rejoined away from the laptop within the short window.                                                                                                                       | A chain of links increases the value of leaked page state; the mailbox design and `docs/phone-link.md` need review and revision before this ships.                                                                                                                                                               |

**[Playback]:** release 1 is the earliest planned instruction change for the voice model and
Claude's voiced requests, so it carries both-mode playback without waiting for release 3's
fuller permission descriptions or release 4's mode controls. This is scheduling of accepted design, not authority to change prompts now. If implementation analysis shows prompt or protocol
work is required earlier than this plan, stop that dependent choice and escalate the options to
Mike; do not infer a new protocol, capability or consent turn.

**[Decided 8]:** the small honesty fixes ride with Daily driver, ahead of this milestone. The
truthful `say` outcome is already shipped. Gap 11's rejoin briefing is still next, with screen
mode's quiet automatic behaviour preserved and facts available on request. Release 2 is not a
reason to postpone that fix, nor authority to build its broader no-call record now.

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

**Accepted direction [Decided 7]:** later; revisit after releases 1 to 3 show what is still hard
by ear. The presenting surface and any third mode remain outside this design's delivery scope.

## Preferences: a dependency, not part of this design

Several choices here are ones people may reasonably want differently [P5]: the starting mode for
each path, how much detail a no-screen reply carries, whether approvals need the codeword spoken,
a stronger second consent confirmation, what happens to an unanswered permission, the rejoin
window. Accepted consequence-graded playback is fixed behaviour under [Playback], not a preference
awaiting that separate design. This document does not design any of them as preferences. Nothing
user-customizable is built until the separate preferences design is written and approved. Until then, each release
ships one fixed behaviour, chosen to lean conservative, and the maintainer's decisions below are
about that fixed behaviour. The bridge-owned mode value is the one structural choice that would make
later preferences easy; it adds nothing a user can configure.

## Invariants in `AGENTS.md` this would touch

- **Consent comes only from the voice model's trigger phrases.** Kept. Two new phrases (mode
  switch) are added to the set the bridge recognises; they grant nothing. The "user says the
  codeword" option keeps the bridge acting only on the model's phrase. Consequential playback
  comes before the existing action trigger; plain playback grants nothing and adds no new trigger
  or consent turn [Playback].
- **Only `say` text is spoken.** Kept: the catch-up quotes only `say` texts and the bridge's own
  facts. The unspoken-briefing option (section 3) would touch it and is not proposed.
- **MCP and CLI have parity.** The shipped `no-live-call` outcome already has the same result on
  the MCP tool and `vox say`, from the shared schema and pinned result strings. This design adds
  no new `say` outcome. The mode adds no agent capability: Claude reads it in the envelope. A
  presenting tool would need both surfaces.
- **The bridge never blocks Claude Code.** The accepted permission policy releases unanswered
  holds to the existing terminal dialog in both modes [Decided 3]; the bridge does not extend its
  hold. Claude may still wait at its own dialog. Denial and longer holds are not chosen.
- **Loopback only** and **Secrets stay on the laptop.** Unchanged by releases 1 to 4. The rejoin
  link (release 5) would carry another single-use link key to the phone through the sealed answer;
  OpenAI and AWS credentials must stay on the laptop. The phone's new link key and a chain of
  single-use calls change the mailbox design's trust boundary, so separate security review remains
  a delivery gate [Decided 6].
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

## Eight settled choices and the approved playback addition

Mike settled these choices on 2026-11-07. Their accepted scope and superseded recommendations are
recorded here so review does not depend on a private decision log. Options remain as rationale and
history, not a new request to choose. On 2026-11-09 Mike approved the design with the addition
recorded after these eight choices (D14, narrowed by D15). Independent adversarial review is
required for design revisions; the maintainer retains merge authority. Approval starts no
implementation and does not settle the empirical questions or ratify mechanisms still proposed
above.

1. **Starting mode for each call path.**
   - a. Phone means no screen, laptop page means screen. A phone at the desk gets longer replies; a
     laptop call away from the desk stays wrong until the user says so (from release 4).
   - b. Always start in no-screen mode. Never strands anyone; every desk call is wordier until the
     user says they can see.
   - c. Always start in screen mode. Today's experience at the desk; the phone stays broken until
     the user speaks up.

   **Decided 1: a.** Mike accepted this as the right default. Phone-link calls start no-screen;
   laptop-page calls start screen. The user corrects it by saying so (with release 4's switching).
   It fits the common use of each path while retaining the wrong-guess costs described above.

2. **How the mode changes during a call.**
   - a. Spoken only, confirmed aloud. Works by ear; the user must remember.
   - b. Spoken, plus a control on the laptop page. Adds a visible switch for the person at the desk.
   - c. Also automatic signals (page visibility, terminal typing). Less to remember; wrong in the
     commonest desk case, and switches the user did not ask for.

   **Decided 2: b, extended.** Mike requested a toggle on both the band (desktop app and terminal)
   and the call's web page, showing the current mode as well as changing it. Spoken changes are
   confirmed aloud. The spoken switch and both visible controls ship together in release 4;
   automatic switching is excluded. This supersedes the recommendation for spoken-only switching
   first and a page control only if requested later.

3. **An unanswered permission when the user has no screen.**
   - a. The terminal dialog decides (today). Safe; the work stalls until the user is home.
   - b. Deny with a reason, and Claude asks again by voice later. Safe; the work continues; Claude
     may route around the step.
   - c. Hold longer and keep asking. Fewer re-asks; blocks Claude longer and needs a plugin release.

   **Decided 3: a in both modes.** Mike rejected the recommendation for b in no-screen mode:
   denying could teach the terminal agent not to do the thing, rather than communicating a timeout.
   Leave the terminal dialog in charge, accepting that work can wait until the user can reach it.
   This also preserves fallback for a second permission, no call, and a call ending.

4. **How strong spoken consent must be away from the desk.**
   - a. As today: the user answers in their words, the voice model speaks the codeword phrase.
   - b. The user must say the codeword. May reduce stray approvals; a little friction every time,
     with reliability unverified.
   - c. a, plus a read-back for actions the bridge knows cannot be undone.

   **Decided 4: a for now**, with a revisit tracked in
   [issue #27](https://github.com/mike-north/agentvox/issues/27), as Mike requested. Keep today's
   user answer and voice-model codeword phrase; stronger consent is deferred, not dismissed.
   Real outdoor calls are still needed to assess stray approvals.

5. **The catch-up after a drop.**
   - a. Spoken automatically on rejoin in no-screen mode only; in screen mode the voice knows but
     does not announce.
   - b. Spoken automatically in both modes. Simplest rule; desk users hear what they could read.
   - c. Only when the user asks. Quietest; a user who does not think to ask misses it.

   **Decided 5: a, plus on demand in either mode.** Mike chose automatic catch-up away from
   the screen and the ability to ask for it, including at the desk. Screen-mode rejoin stays quiet;
   asking for the catch-up draws on the known facts. This extends the original automatic-only
   recommendation without turning every desk rejoin into an announcement.

6. **Rejoining from the phone without the laptop.**
   - a. Not supported. Simplest and most secure; a dropped walk call is over.
   - b. A single-use rejoin link handed to the phone with each call, valid for a few minutes. Covers
     short drops; a chain of links instead of one.
   - c. Device pairing. Rejoin any time; a large security design.

   **Decided 6: b**, a single-use rejoin link with a minutes-long window after the drop, gated
   on its own security review. Mike chose the short-window link for now. Trust currently belongs
   to the link, not to the device; pairing is deferred to its own later design. The exact window
   and security mechanism are not settled by this choice.

7. **A presenting surface (the whiteboard redesign).**
   - a. Not now. Revisit after releases 1 to 3.
   - b. Write its design next to this one. Earlier glanceable output on the phone; competes with
     this milestone for attention.

   **Decided 7: a.** Mike chose "Later": revisit after releases 1 to 3. No presenting surface,
   third mode or parallel presenting design is commissioned here.

8. **Whether the small honesty fixes ride with Daily driver.** The truthful `say` outcome and
   the briefing that stops promising a result serve both milestones. The outcome already shipped;
   only gap 11's briefing fix remains next.
   - a. Ship them with Daily driver work. Users get them sooner; this milestone starts smaller.
   - b. Keep them in release 2 here (the original alternative, before gap 10 shipped). Cleaner
     milestone boundaries, but no longer a way to schedule the shipped outcome.

   **Decided 8: a.** Mike chose to fix the honesty gaps with Daily driver. The shipped
   `no-live-call` outcome is removed from release 2's future work. Gap 11 must stop promising a
   result, state only known facts and "still working" only for an open turn, stay quiet at the
   desk unless asked, and include known completion facts. The proposed no-call record is not
   designed or authorized for implementation by this decision.

### Accepted addition: consequence-graded decision playback (2026-11-09)

**D14, amended by D15 [Playback]:** Mike approved the eight choices and required short, plain
playback of consequential decisions before acting, while the user can still stop or correct the
interpretation. D15 narrows D14's every-decision wording: consequence is graded, with irreversible,
public or hard-to-undo decisions played back; brainstorming, option exploration and ordinary
product discussion are not echoed. Releases, merges, tool permissions, bypassing review, ending or
replacing calls and stopping work are examples, not a closed list.

The requirement covers the voice model and Claude answering voiced requests in both modes.
Section 4 states the rule and semantic examples; numbered design release 1 carries it through the
instruction work already planned there, with additional speech on laptop calls as well as phone
calls. Choice 2's mode-change confirmation remains in release 4. Choice 4 remains unchanged:
playback supplements today's consent phrases and never replaces them or requires a second answer.

This makes the interpretation audible before consequences [P2] and distinguishes intent from
completion [P4]. Added speech and time [P3][P9] are accepted for consequential decisions; echoing
ordinary discussion would be noise. The design approval authorizes no implementation. Design
revisions require independent adversarial review and a maintainer merge decision; preferences,
other held work and issue #14 remain held.
